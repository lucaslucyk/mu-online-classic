#include "stdafx.h"
#include "SoloServer.h"
#include "SoloTransport.h"
#include "SoloDataServer.h"
#include "GameMain.h"
#include "MiniDump.h"
#include "Path.h"
#include "QueueTimer.h"
#include "ServerDisplayer.h"
#include "ServerInfo.h"
#include "SocketManager.h"
#include "User.h"
#include "Util.h"
#include "Protocol.h"
#include "MonsterManager.h"
#include "SoloDifficulty.h"
#include "PacketManager.h"
#include "DSProtocol.h"
#include "GameMaster.h"
#include "Trade.h"

#include <cstring>
#include <filesystem>

// Define SOLO_TRACE_PACKETS for verbose protocol tracing in diagnostic builds.
// Per-packet printf/flush otherwise floods the worker/main-thread message queue.
static bool g_SoloServerInitialized = false;

extern "C" {

SOLO_API int SoloServer_Init(const char* dataDir, const char* saveDir)
{
	if (g_SoloServerInitialized)
	{
		LogAdd(LOG_BLUE, "[SoloServer] Server already initialized");
		return 1;
	}

	std::setlocale(LC_ALL, "C");
	CMiniDump::Start();
	SetLargeRand();

	const char* actualDataDir = (dataDir && dataDir[0] != '\0') ? dataDir : "./Data";
	const char* actualSaveDir = (saveDir && saveDir[0] != '\0') ? saveDir : "./saves";

	gPath.SetMainPath(actualDataDir);
	SoloDataServer_Init(actualSaveDir);

	char startupPath[MAX_PATH];
	std::snprintf(startupPath, sizeof(startupPath), "%s/GameServerInfo - StartUp.dat", actualDataDir);

	gServerInfo.ReadStartupInfo("GameServerInfo", startupPath);
	gServerDisplayer.Init(nullptr);

	if (gSocketManager.Start((WORD)gServerInfo.m_ServerPort) == 0)
	{
		LogAdd(LOG_RED, "[SoloServer] Could not start SoloSocketManager");
		return 0;
	}

	GameMainInit(nullptr);

	JoinServerConnect();
	DataServerConnect();

#if SOLO_MULTIPLAYER
	// The shipped Data/Util/GameMaster.txt holds test accounts. A shared world
	// only trusts the operator's list in the save directory (empty if missing).
	gGameMaster.Clear();
	{
		std::string gmPath = std::string(actualSaveDir) + "/GameMaster.txt";
		std::error_code ec;
		if (std::filesystem::is_regular_file(gmPath, ec))
		{
			gGameMaster.Load(gmPath.c_str());
		}
		LogAdd(LOG_BLUE, "[SoloServer] GameMaster list: %d entr(y/ies) from %s", gGameMaster.GetCount(), gmPath.c_str());
	}
#endif

	// Setup game tick timers
	gQueueTimer.CreateTimer(QUEUE_TIMER_MONSTER, 100, &QueueTimerCallback);
	gQueueTimer.CreateTimer(QUEUE_TIMER_MONSTER_MOVE, 100, &QueueTimerCallback);
	gQueueTimer.CreateTimer(QUEUE_TIMER_EVENT, 100, &QueueTimerCallback);
	gQueueTimer.CreateTimer(QUEUE_TIMER_VIEWPORT, 1000, &QueueTimerCallback);
	gQueueTimer.CreateTimer(QUEUE_TIMER_FIRST, 1000, &QueueTimerCallback);
	gQueueTimer.CreateTimer(QUEUE_TIMER_CLOSE, 1000, &QueueTimerCallback);
	gQueueTimer.CreateTimer(QUEUE_TIMER_ACCOUNT_LEVEL, 60000, &QueueTimerCallback);

	SoloDifficulty_Apply(SoloDifficulty_GetMode());

	g_SoloServerInitialized = true;
	LogAdd(LOG_GREEN, "[SoloServer] Solo Classic MU Server started successfully!");

	return 1;
}

SOLO_API void SoloServer_Tick(int elapsedMs)
{
	if (!g_SoloServerInitialized)
	{
		return;
	}

	gQueueTimer.Tick(elapsedMs);
}

SOLO_API int SoloServer_ConnectPlayer(const char* ipAddress)
{
	if (!g_SoloServerInitialized)
	{
		return -1;
	}

	char ip[16] = "127.0.0.1";
	if (ipAddress && ipAddress[0] != '\0')
	{
		std::strncpy(ip, ipAddress, sizeof(ip) - 1);
		ip[sizeof(ip) - 1] = '\0';
	}

	SOCKET dummySocket = 1;
	int index = gObjAddSearch(dummySocket, ip);
	if (index == -1)
	{
		LogAdd(LOG_RED, "[SoloServer] gObjAddSearch failed");
		return -1;
	}

	if (gObjAdd(dummySocket, ip, index) == -1)
	{
		LogAdd(LOG_RED, "[SoloServer] gObjAdd failed for index %d", index);
		return -1;
	}

	LPOBJ lpObj = &gObj[index];
	if (lpObj->PerSocketContext != nullptr)
	{
		lpObj->PerSocketContext->Socket = dummySocket;
		lpObj->PerSocketContext->Index = index;
	}

	SoloTransport_SetPlayerIndex(index);

#if SOLO_MULTIPLAYER
	SoloSession_Clear(index);
#endif

	// Send initial greeting packet (F1 00 Connect Client / JoinServer)
	GCConnectClientSend(index, 1);
	LogAdd(LOG_GREEN, "[SoloServer] Player session created: index %d", index);

	return index;
}

SOLO_API void SoloServer_DisconnectPlayer(int aIndex)
{
#if SOLO_MULTIPLAYER
	// No implicit "current player" in a shared world: the host must name the index.
	if (aIndex <= 0)
	{
		return;
	}
#else
	if (aIndex <= 0)
	{
		aIndex = SoloTransport_GetPlayerIndex();
	}
#endif

	if (OBJECT_USER_RANGE(aIndex) && gObj[aIndex].Connected != OBJECT_OFFLINE)
	{
		CloseClient(aIndex);
	}
}

// Largest client frame accepted. The packet manager reassembly buffer holds
// 2047 bytes (PacketManager.cpp AddData), and the web client never sends more.
static const int kSoloMaxClientFrame = 2047;

// C3/C4 bodies are whole 11-byte blocks; each decrypts to at most 8 bytes and
// only the last block may be short. Returns the decrypted size or -1.
static int SoloDecryptFrameBody(BYTE* target, const BYTE* source, int sourceSize)
{
	if (sourceSize <= 0 || (sourceSize % 11) != 0)
	{
		return -1;
	}

	int blocks = sourceSize / 11;
	int total = 0;
	for (int n = 0; n < blocks; ++n)
	{
		int result = gPacketManager.DecryptBlock(&target[n * 8], const_cast<BYTE*>(&source[n * 11]));
		if (result < 1 || result > 8 || (n < blocks - 1 && result != 8))
		{
			return -1;
		}
		total += result;
	}
	return total;
}

// exactFrame=true (multiplayer transport): data must be exactly one frame whose
// header length equals size, validated before anything is decrypted.
// exactFrame=false keeps the legacy solo behaviour (first frame of the buffer).
static int SoloProcessClientFrame(int playerIndex, const uint8_t* data, int size, bool exactFrame)
{
	if (!g_SoloServerInitialized || !data || size <= 0)
	{
		return 0;
	}

	if (!OBJECT_USER_RANGE(playerIndex) || gObj[playerIndex].Connected == OBJECT_OFFLINE)
	{
		LogAdd(LOG_RED, "[SoloServer] Received packet but player index %d is not connected", playerIndex);
		return 0;
	}

	// Bounds the C3/C4 decrypt below: 2047 input bytes decrypt to at most 1488,
	// well inside DecBuff, so a hostile size can no longer overflow the stack.
	if (size > kSoloMaxClientFrame)
	{
		LogAdd(LOG_RED, "[SoloServer] Rejected oversized frame from %d (size %d)", playerIndex, size);
		return 0;
	}

	BYTE header = data[0];
	BYTE DecBuff[MAX_MAIN_PACKET_SIZE];
	int DecSize = 0;
	BYTE DecSerial = 0;
	BYTE head = 0;

	// Handlers cast the buffer to their struct without a size check; zeroing keeps
	// any read past a short frame on defined data.
	std::memset(DecBuff, 0, sizeof(DecBuff));

	if (exactFrame)
	{
		int headerSize = (header == 0xC1 || header == 0xC3) ? 2 : ((header == 0xC2 || header == 0xC4) ? 3 : 0);
		if (headerSize == 0 || size <= headerSize)
		{
			return 0;
		}
		int declared = (headerSize == 2) ? data[1] : ((data[1] << 8) | data[2]);
		if (declared != size)
		{
			LogAdd(LOG_RED, "[SoloServer] Rejected frame from %d: size %d != declared %d", playerIndex, size, declared);
			return 0;
		}
		if ((header == 0xC1 && size < 3) || (header == 0xC2 && size < 4))
		{
			return 0;
		}
	}

#ifdef SOLO_TRACE_PACKETS
	printf("[SoloServer] RecvPacket size=%d, header=0x%02X\n", size, data[0]);
	fflush(stdout);
#endif

	if (header == 0xC3 || header == 0xC4)
	{
		if (header == 0xC3)
		{
			if (exactFrame)
			{
				int plain = SoloDecryptFrameBody(&DecBuff[1], &data[2], size - 2);
				if (plain < 2)
				{
					LogAdd(LOG_RED, "[SoloServer] Rejected C3 frame from %d: decrypt failed", playerIndex);
					return 0;
				}
				DecSize = plain + 1;
			}
			else
			{
				DecSize = gPacketManager.Decrypt(&DecBuff[1], const_cast<BYTE*>(&data[2]), (size - 2)) + 1;
			}
			DecSerial = DecBuff[1];
			header = 0xC1;
			head = DecBuff[2];
			DecBuff[0] = header;
			DecBuff[1] = DecSize;

#ifdef SOLO_TRACE_PACKETS
			printf("[SoloServer] C3 Decrypt: DecSize=%d, DecSerial=%d, head=0x%02X, sub=0x%02X\n", DecSize, DecSerial, head, DecBuff[3]);
			fflush(stdout);
#endif

			if (!gPacketManager.AddData(&DecBuff[0], DecSize) || !gPacketManager.ExtractPacket(DecBuff))
			{
				printf("[SoloServer] Failed to extract C3 packet (size %d, decSize %d)\n", size, DecSize);
				fflush(stdout);
				LogAdd(LOG_RED, "[SoloServer] Failed to extract C3 packet (size %d, decSize %d)", size, DecSize);
				return 0;
			}

#ifdef SOLO_TRACE_PACKETS
			printf("[SoloServer] ProtocolCore dispatch: head=0x%02X, sub=0x%02X, DecSize=%d, serial=%d\n", head, DecBuff[3], DecSize, DecSerial);
			fflush(stdout);
#endif

			ProtocolCore(head, DecBuff, DecSize, playerIndex, 1, DecSerial);
		}
		else
		{
			if (exactFrame)
			{
				int plain = SoloDecryptFrameBody(&DecBuff[2], &data[3], size - 3);
				if (plain < 2)
				{
					LogAdd(LOG_RED, "[SoloServer] Rejected C4 frame from %d: decrypt failed", playerIndex);
					return 0;
				}
				DecSize = plain + 2;
			}
			else
			{
				DecSize = gPacketManager.Decrypt(&DecBuff[2], const_cast<BYTE*>(&data[3]), (size - 3)) + 2;
			}
			DecSerial = DecBuff[2];
			header = 0xC2;
			head = DecBuff[3];
			DecBuff[0] = header;
			DecBuff[1] = HIBYTE(DecSize);
			DecBuff[2] = LOBYTE(DecSize);

			if (!gPacketManager.AddData(DecBuff, DecSize) || !gPacketManager.ExtractPacket(DecBuff))
			{
				LogAdd(LOG_RED, "[SoloServer] Failed to extract C4 packet (size %d, decSize %d)", size, DecSize);
				return 0;
			}

			ProtocolCore(head, DecBuff, DecSize, playerIndex, 1, DecSerial);
		}
	}
	else if (header == 0xC1 || header == 0xC2)
	{
		if (!gPacketManager.AddData(const_cast<BYTE*>(data), size) || !gPacketManager.ExtractPacket(DecBuff))
		{
			printf("[SoloServer] Failed to extract C1/C2 packet (size %d)\n", size);
			fflush(stdout);
			LogAdd(LOG_RED, "[SoloServer] Failed to extract C1/C2 packet (size %d)", size);
			return 0;
		}

		head = (header == 0xC1) ? DecBuff[2] : DecBuff[3];
#ifdef SOLO_TRACE_PACKETS
		BYTE sub = (header == 0xC1) ? ((size > 3) ? DecBuff[3] : 0) : ((size > 4) ? DecBuff[4] : 0);
		printf("[SoloServer] ProtocolCore dispatch: head=0x%02X, sub=0x%02X, size=%d\n", head, sub, size);
		fflush(stdout);
#endif

		ProtocolCore(head, DecBuff, size, playerIndex, 0, -1);
	}
	else
	{
		LogAdd(LOG_RED, "[SoloServer] Unknown packet header 0x%02X (size %d)", header, size);
		return 0;
	}

	return 1;
}

SOLO_API void SoloServer_ReceiveClientPacket(const uint8_t* data, int size)
{
#if SOLO_MULTIPLAYER
	// "Last connected player" has no meaning with several players; the host must
	// use SoloServer_ReceiveClientPacketFor.
	(void)data;
	(void)size;
#else
	SoloProcessClientFrame(SoloTransport_GetPlayerIndex(), data, size, false);
#endif
}

SOLO_API int SoloServer_ReceiveClientPacketFor(int aIndex, const uint8_t* data, int size)
{
	return SoloProcessClientFrame(aIndex, data, size, true);
}

SOLO_API void SoloServer_SetSendCallback(void (*callback)(const uint8_t* data, int size))
{
	SoloTransport_SetSendCallback(callback);
}

SOLO_API void SoloServer_SetSendCallbackEx(void (*callback)(int aIndex, const uint8_t* data, int size))
{
	SoloTransport_SetSendCallbackEx(callback);
}

SOLO_API void SoloServer_SetDisconnectCallback(void (*callback)(int aIndex))
{
	SoloTransport_SetDisconnectCallback(callback);
}

SOLO_API void SoloServer_SetSaveCallback(void (*callback)())
{
	SoloDataServer_SetSaveEventCallback(callback);
}

SOLO_API int SoloServer_SaveAll()
{
	if (!g_SoloServerInitialized)
	{
		return 0;
	}

#if SOLO_MULTIPLAYER
	// Cancel open trades first, as CharacterGameClose does: mid-trade the
	// inventory is the transaction copy without the items put in the trade
	// window, so saving it as is would lose them (the gateway's shutdown and
	// crash fallback use SaveAll as the final save).
	for (int n = OBJECT_START_USER; n < MAX_OBJECT; ++n)
	{
		if (gObjIsConnectedGP(n) != 0 && gObj[n].Type == OBJECT_USER && gObj[n].Interface.use != 0 && gObj[n].Interface.type == INTERFACE_TRADE)
		{
			bool accepted = gObj[n].Interface.state != 0;
			gTrade.ResetTrade(n);
			if (accepted)
			{
				gTrade.GCTradeResultSend(n, 0);
			}
		}
	}
#endif

	int savedCount = 0;
	for (int n = OBJECT_START_USER; n < MAX_OBJECT; ++n)
	{
		if (gObjIsConnectedGP(n) != 0 && gObj[n].Type == OBJECT_USER)
		{
			gObjFixInventoryPointer(n);
			GDCharacterInfoSaveSend(n);
			savedCount++;
		}
	}
	LogAdd(LOG_BLUE, "[SoloServer] SoloServer_SaveAll completed: %d active player(s) flushed to disk", savedCount);
	return savedCount;
}

SOLO_API int SoloServer_GetPlayerCount()
{
	return gObjTotalUser;
}

SOLO_API int SoloServer_GetMonsterCount()
{
	return gObjTotalMonster;
}

SOLO_API void SoloServer_SetDifficulty(int mode)
{
#if SOLO_MULTIPLAYER
	// The realm is fixed for the life of the process: monsters are scaled when
	// they spawn during Init, and rates/shops are shared by every player.
	if (g_SoloServerInitialized)
	{
		LogAdd(LOG_RED, "[SoloServer] SetDifficulty(%d) refused: difficulty is fixed once the server is initialized", mode);
		return;
	}
	SoloDifficulty_SetMode((SOLO_DIFFICULTY_MODE)mode);
#else
	SoloDifficulty_Apply((SOLO_DIFFICULTY_MODE)mode);
#endif
}

SOLO_API int SoloServer_GetDifficulty()
{
	return (int)SoloDifficulty_GetMode();
}

SOLO_API void SoloServer_SetExpRate(int rate)
{
#if SOLO_MULTIPLAYER
	if (g_SoloServerInitialized)
	{
		LogAdd(LOG_RED, "[SoloServer] SetExpRate(%d) refused: rates are fixed once the server is initialized", rate);
		return;
	}
	SoloDifficulty_SetExpRateOverride(rate);
	SoloDifficulty_SetMode(SoloDifficulty_GetMode());
#else
	SoloDifficulty_SetExpRateOverride(rate);
	SoloDifficulty_Apply(SoloDifficulty_GetMode());
#endif
}

SOLO_API int SoloServer_GetExpRate()
{
	return SoloDifficulty_Get().expRate;
}

#if SOLO_MULTIPLAYER
SOLO_API int SoloServer_SetSessionAccount(int aIndex, const char* account)
{
	if (!g_SoloServerInitialized || !OBJECT_USER_RANGE(aIndex) || gObj[aIndex].Connected != OBJECT_CONNECTED)
	{
		return 0;
	}

	if (!SoloIsValidSaveName(account))
	{
		LogAdd(LOG_RED, "[SoloServer] SetSessionAccount refused for index %d: invalid account name", aIndex);
		return 0;
	}

	return SoloSession_SetAccount(aIndex, account) ? 1 : 0;
}
#endif

} // extern "C"

