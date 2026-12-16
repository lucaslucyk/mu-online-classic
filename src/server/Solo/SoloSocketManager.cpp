#include "stdafx.h"
#include "SocketManager.h"
#include "SoloTransport.h"
#include "User.h"
#include "ServerDisplayer.h"
#include "Util.h"
#include "Log.h"
#include "PacketManager.h"
#include "SerialCheck.h"

#include <cstring>

CSocketManager gSocketManager;

static SoloPacketCallback g_SoloSendCallback = nullptr;
static SoloPacketCallbackEx g_SoloSendCallbackEx = nullptr;
static SoloDisconnectCallback g_SoloDisconnectCallback = nullptr;
static int g_SoloPlayerIndex = -1;

#if SOLO_MULTIPLAYER
// One slot per user index; an empty string means "no account bound".
static char g_SessionAccount[MAX_OBJECT_USER][11] = {};

bool SoloSession_SetAccount(int aIndex, const char* account)
{
	if (!OBJECT_USER_RANGE(aIndex) || account == nullptr || std::strlen(account) >= sizeof(g_SessionAccount[0]))
	{
		return false;
	}
	std::memset(g_SessionAccount[aIndex - OBJECT_START_USER], 0, sizeof(g_SessionAccount[0]));
	std::strcpy(g_SessionAccount[aIndex - OBJECT_START_USER], account);
	return true;
}

const char* SoloSession_GetAccount(int aIndex)
{
	if (!OBJECT_USER_RANGE(aIndex) || g_SessionAccount[aIndex - OBJECT_START_USER][0] == '\0')
	{
		return nullptr;
	}
	return g_SessionAccount[aIndex - OBJECT_START_USER];
}

void SoloSession_Clear(int aIndex)
{
	if (OBJECT_USER_RANGE(aIndex))
	{
		std::memset(g_SessionAccount[aIndex - OBJECT_START_USER], 0, sizeof(g_SessionAccount[0]));
	}
}
#endif

void SoloTransport_SetSendCallback(SoloPacketCallback callback)
{
	g_SoloSendCallback = callback;
}

void SoloTransport_SetSendCallbackEx(SoloPacketCallbackEx callback)
{
	g_SoloSendCallbackEx = callback;
}

void SoloTransport_SetDisconnectCallback(SoloDisconnectCallback callback)
{
	g_SoloDisconnectCallback = callback;
}

void SoloTransport_SendToClient(int aIndex, const uint8_t* data, int size)
{
	if (data == nullptr || size <= 0)
	{
		return;
	}

	if (g_SoloSendCallbackEx != nullptr)
	{
		g_SoloSendCallbackEx(aIndex, data, size);
	}

	if (g_SoloSendCallback != nullptr)
	{
		g_SoloSendCallback(data, size);
	}
}

int SoloTransport_GetPlayerIndex()
{
	return g_SoloPlayerIndex;
}

void SoloTransport_SetPlayerIndex(int index)
{
	g_SoloPlayerIndex = index;
}

CSocketManager::CSocketManager()
{
}

CSocketManager::~CSocketManager()
{
	this->Clean();
}

bool CSocketManager::Start(WORD port)
{
	LogAdd(LOG_BLUE, "[SoloSocketManager] In-memory transport initialized");
	return true;
}

void CSocketManager::Clean()
{
}

bool CSocketManager::CreateListenSocket()
{
	return true;
}

bool CSocketManager::CreateCompletionPort()
{
	return true;
}

bool CSocketManager::CreateAcceptThread()
{
	return true;
}

bool CSocketManager::CreateWorkerThread()
{
	return true;
}

bool CSocketManager::CreateServerQueue()
{
	return true;
}

bool CSocketManager::DataRecv(int index, IO_MAIN_BUFFER* lpIoBuffer)
{
	return true;
}

bool CSocketManager::DataSend(int index, BYTE* lpMsg, int size)
{
	if (lpMsg == nullptr || size <= 0)
	{
		return false;
	}

	BYTE send[MAX_MAIN_PACKET_SIZE];
	memcpy(send, lpMsg, size);

	if (lpMsg[0] == 0xC3 || lpMsg[0] == 0xC4)
	{
		if (lpMsg[0] == 0xC3)
		{
			BYTE save = lpMsg[1];
			lpMsg[1] = (OBJECT_USER_RANGE(index)) ? gSerialCheck[index].GetSendSerial() : 0;
			size = gPacketManager.Encrypt(&send[2], &lpMsg[1], (size - 1)) + 2;
			lpMsg[1] = save;
			send[0] = 0xC3;
			send[1] = size;
		}
		else
		{
			BYTE save = lpMsg[2];
			lpMsg[2] = (OBJECT_USER_RANGE(index)) ? gSerialCheck[index].GetSendSerial() : 0;
			size = gPacketManager.Encrypt(&send[3], &lpMsg[2], (size - 2)) + 3;
			lpMsg[2] = save;
			send[0] = 0xC4;
			send[1] = HIBYTE(size);
			send[2] = LOBYTE(size);
		}
	}

	SoloTransport_SendToClient(index, send, size);
	return true;
}

void CSocketManager::Disconnect(int index)
{
	if (OBJECT_USER_RANGE(index) && gObj[index].Connected != OBJECT_OFFLINE)
	{
		gObjDel(index);
		if (g_SoloPlayerIndex == index)
		{
			g_SoloPlayerIndex = -1;
		}
#if SOLO_MULTIPLAYER
		SoloSession_Clear(index);
#endif
		LogAdd(LOG_BLUE, "[SoloSocketManager] Player disconnected: index %d", index);

		// Every user disconnect (CloseClient from game logic or a host request)
		// ends here, so the host learns about all of them and can close its socket.
		if (g_SoloDisconnectCallback != nullptr)
		{
			g_SoloDisconnectCallback(index);
		}
	}
}

void CSocketManager::OnRecv(int index, DWORD IoSize, IO_RECV_CONTEXT* lpIoContext)
{
}

void CSocketManager::OnSend(int index, DWORD IoSize, IO_SEND_CONTEXT* lpIoContext)
{
}
