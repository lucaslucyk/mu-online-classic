#include "stdafx.h"
#include "SoloDataServer.h"
#include "DSProtocol.h"
#include "JSProtocol.h"
#include "DefaultClassInfo.h"
#include "Warehouse.h"
#include "CommandManager.h"
#include "ServerDisplayer.h"
#include "Log.h"
#include "Util.h"
#include "User.h"
#include "GoldenArcher.h"
#include "GoldenArcherBingo.h"
#include "Guild.h"
#include "GuildManager.h"
#include "ServerInfo.h"
#if SOLO_MULTIPLAYER
#include "SoloTransport.h"
#endif

#include <vector>
#include <algorithm>
#include <string>
#include <fstream>
#include <filesystem>
#include <cstddef>
#include <cstring>
#include <ctime>

namespace fs = std::filesystem;

static std::string g_SaveDirectory = "./saves";
static SoloSaveEventCallback g_SoloSaveEventCallback = nullptr;

void SoloDataServer_SetSaveEventCallback(SoloSaveEventCallback callback)
{
	g_SoloSaveEventCallback = callback;
}

struct SOLO_SAVED_CHARACTER_HEADER
{
	char name[11];
	BYTE slot;
	WORD level;
	BYTE Class;
	BYTE CtlCode;
	BYTE equipment[60];
};

struct SOLO_CHARACTER_EXTENSION
{
	DWORD Reset;
	DWORD GrandReset;
};

struct SOLO_ACCOUNT_DATA
{
	char account[11];
	BYTE characterCount;
	SOLO_SAVED_CHARACTER_HEADER characters[5];
};

#if SOLO_MULTIPLAYER
bool SoloIsValidSaveName(const char* name)
{
	if (name == nullptr)
	{
		return false;
	}

	size_t len = strnlen(name, 11);
	if (len == 0 || len > 10)
	{
		return false;
	}

	for (size_t i = 0; i < len; ++i)
	{
		char c = name[i];
		bool ok = (c >= 'A' && c <= 'Z') || (c >= 'a' && c <= 'z') || (c >= '0' && c <= '9') || c == '_';
		if (!ok)
		{
			return false;
		}
	}
	return true;
}
#endif

// Names come from the network. In the multiplayer build a name outside the
// whitelist yields an empty path, which every caller treats as "no file".
static std::string BuildSavePath(const char* prefix, const char* name)
{
#if SOLO_MULTIPLAYER
	if (!SoloIsValidSaveName(name))
	{
		return std::string();
	}
#endif
	return g_SaveDirectory + "/" + prefix + std::string(name) + ".dat";
}

static std::string GetAccountFilePath(const char* account)
{
	return BuildSavePath("account_", account);
}

static std::string GetCharacterFilePath(const char* name)
{
	return BuildSavePath("char_", name);
}

static std::string GetWarehouseFilePath(const char* account)
{
	return BuildSavePath("warehouse_", account);
}

// Per character client options: skill hotkeys (Ctrl+number), Q/W/E items,
// auto-attack/whisper flags and chat window. Kept apart from char_<name>.dat
// so the character file layout stays as it is.
static std::string GetOptionFilePath(const char* name)
{
	return BuildSavePath("option_", name);
}

#pragma pack(push, 1)
struct SOLO_OPTION_DATA
{
	BYTE SkillKey[10];
	BYTE GameOption;
	BYTE QKey;
	BYTE WKey;
	BYTE EKey;
	BYTE ChatWindow;
};
#pragma pack(pop)

// Writes part1 followed by optional part2. The multiplayer build writes
// <path>.tmp and renames it over <path>, so a crash mid-write never leaves a
// truncated save (rename maps to an atomic fs.renameSync on NODEFS).
static bool WriteSaveFile(const std::string& path, const void* part1, size_t size1, const void* part2 = nullptr, size_t size2 = 0)
{
	if (path.empty())
	{
		return false;
	}

#if SOLO_MULTIPLAYER
	std::string tmpPath = path + ".tmp";
	{
		std::ofstream file(tmpPath, std::ios::binary | std::ios::trunc);
		if (!file.is_open())
		{
			return false;
		}
		file.write(reinterpret_cast<const char*>(part1), size1);
		if (part2 != nullptr)
		{
			file.write(reinterpret_cast<const char*>(part2), size2);
		}
		file.flush();
		if (!file.good())
		{
			file.close();
			std::error_code ec;
			fs::remove(tmpPath, ec);
			return false;
		}
	}

	std::error_code ec;
	fs::rename(tmpPath, path, ec);
	if (ec)
	{
		LogAdd(LOG_RED, "[SoloDataServer] Could not replace %s: %s", path.c_str(), ec.message().c_str());
		std::error_code ec2;
		fs::remove(tmpPath, ec2);
		return false;
	}
	return true;
#else
	std::ofstream file(path, std::ios::binary | std::ios::trunc);
	if (!file.is_open())
	{
		return false;
	}
	file.write(reinterpret_cast<const char*>(part1), size1);
	if (part2 != nullptr)
	{
		file.write(reinterpret_cast<const char*>(part2), size2);
	}
	return file.good();
#endif
}

#if SOLO_MULTIPLAYER
// Character names are unique across all accounts, compared case-insensitively
// so two players cannot hold "Hero" and "hero" (and case-insensitive host file
// systems cannot merge them). Fails closed if the directory cannot be read.
static bool CharacterNameExists(const char* name)
{
	std::error_code ec;
	fs::directory_iterator it(g_SaveDirectory, ec);
	if (ec)
	{
		return true;
	}

	for (const auto& entry : it)
	{
		std::string fname = entry.path().filename().string();
		if (fname.size() > 9 && fname.rfind("char_", 0) == 0 && fname.compare(fname.size() - 4, 4, ".dat") == 0)
		{
			std::string stem = fname.substr(5, fname.size() - 9);
			if (_stricmp(stem.c_str(), name) == 0)
			{
				return true;
			}
		}
	}
	return false;
}

// Case-insensitive compare of two fixed-size, possibly unterminated account fields.
static bool SameAccountName(const char* a, size_t aSize, const char* b, size_t bSize)
{
	char x[32] = { 0 };
	char y[32] = { 0 };
	std::memcpy(x, a, (aSize < sizeof(x) - 1) ? aSize : sizeof(x) - 1);
	std::memcpy(y, b, (bSize < sizeof(y) - 1) ? bSize : sizeof(y) - 1);
	return _stricmp(x, y) == 0;
}

static bool CharacterIsOnline(const char* name, int exceptIndex)
{
	for (int n = OBJECT_START_USER; n < MAX_OBJECT; ++n)
	{
		if (n != exceptIndex && gObj[n].Connected == OBJECT_ONLINE && _stricmp(gObj[n].Name, name) == 0)
		{
			return true;
		}
	}
	return false;
}

static bool AccountIsOnline(const char* account, int exceptIndex)
{
	for (int n = OBJECT_START_USER; n < MAX_OBJECT; ++n)
	{
		if (n != exceptIndex && gObj[n].Connected >= OBJECT_LOGGED && _stricmp(gObj[n].Account, account) == 0)
		{
			return true;
		}
	}
	return false;
}

// Item serials must never repeat, also across restarts. The counter on disk is
// a reservation: every serial up to the stored value may have been issued, so a
// restart continues above it. Reserving in blocks avoids a disk write per drop.
static const DWORD kItemSerialReserveBlock = 1000;
static DWORD g_ItemSerialLast = 0;
static DWORD g_ItemSerialReserved = 0;

#endif

// Golden Archer event data per account: Rena/Stone counts, the lucky number
// not registered yet, and the registered ones (13 bytes each) after the head.
static std::string GetArcherFilePath(const char* account)
{
	return BuildSavePath("archer_", account);
}

#define SOLO_ARCHER_MAX_REGISTERED 1000

#pragma pack(push, 1)
struct SOLO_ARCHER_DATA
{
	int count[GOLDEN_ARCHER_MAX_COINS];
	char LuckyNumber[13];
	int registered;
};
#pragma pack(pop)

struct SoloArcherRecord
{
	SOLO_ARCHER_DATA data;
	std::vector<std::string> registered;
};

static void LoadArcherRecord(const std::string& path, SoloArcherRecord& rec)
{
	std::memset(&rec.data, 0, sizeof(rec.data));
	rec.registered.clear();
	if (path.empty())
	{
		return;
	}
	std::ifstream file(path, std::ios::binary);
	if (!file.is_open() || !file.read(reinterpret_cast<char*>(&rec.data), sizeof(rec.data)))
	{
		std::memset(&rec.data, 0, sizeof(rec.data));
		return;
	}
	rec.data.LuckyNumber[12] = 0;
	int n = rec.data.registered;
	n = (n < 0) ? 0 : ((n > SOLO_ARCHER_MAX_REGISTERED) ? SOLO_ARCHER_MAX_REGISTERED : n);
	char number[13];
	for (int i = 0; i < n && file.read(number, sizeof(number)); ++i)
	{
		number[12] = 0;
		rec.registered.push_back(number);
	}
	rec.data.registered = (int)rec.registered.size();
}

static bool SaveArcherRecord(const std::string& path, SoloArcherRecord& rec)
{
	while (rec.registered.size() > SOLO_ARCHER_MAX_REGISTERED)
	{
		rec.registered.erase(rec.registered.begin());
	}
	rec.data.registered = (int)rec.registered.size();
	std::string tail(rec.registered.size() * 13, '\0');
	for (size_t i = 0; i < rec.registered.size(); ++i)
	{
		std::memcpy(&tail[i * 13], rec.registered[i].c_str(), (std::min)(rec.registered[i].size(), (size_t)12));
	}
	return WriteSaveFile(path, &rec.data, sizeof(rec.data), tail.data(), tail.size());
}

// Accounts with a Golden Archer file, read from the save folder names.
static std::vector<std::string> ListArcherAccounts()
{
	std::vector<std::string> out;
	std::error_code ec;
	for (fs::directory_iterator it(g_SaveDirectory, ec), end; !ec && it != end; it.increment(ec))
	{
		std::string file = it->path().filename().string();
		if (file.size() > 12 && file.compare(0, 7, "archer_") == 0 && file.compare(file.size() - 4, 4, ".dat") == 0)
		{
			out.push_back(file.substr(7, file.size() - 11));
		}
	}
	return out;
}

// Guilds, all in one file: guilds.dat holds a head (magic, next guild number,
// count) and one fixed record per guild. Members[0] is always the master. The
// GameServer only knows the guilds of the characters it has loaded; this file
// is the list a real DataServer keeps in its database.
static std::string GetGuildFilePath()
{
	return g_SaveDirectory + "/guilds.dat";
}

#define SOLO_GUILD_FILE_MAGIC 0x31444C47 // "GLD1"
#define SOLO_GUILD_MAX_COUNT 10000

#pragma pack(push, 1)
struct SOLO_GUILD_FILE_HEAD
{
	DWORD magic;
	DWORD NextNumber;
	DWORD count;
};

struct SOLO_GUILD_MEMBER_DATA
{
	char Name[11];
	BYTE status;
};

struct SOLO_GUILD_DATA
{
	DWORD Number;
	char Name[9];
	BYTE Mark[32];
	char Notice[60];
	DWORD Score;
	BYTE count;
	SOLO_GUILD_MEMBER_DATA Members[MAX_GUILD_MEMBER];
};
#pragma pack(pop)

struct SoloGuildList
{
	DWORD NextNumber;
	std::vector<SOLO_GUILD_DATA> guilds;
};

// Copies a fixed-size, possibly unterminated name field into a terminated one.
template <size_t N>
static void CopyGuildText(char (&dst)[N], const char* src, size_t srcSize)
{
	std::memset(dst, 0, N);
	std::memcpy(dst, src, (std::min)(srcSize, N - 1));
}

static void LoadGuildList(SoloGuildList& list)
{
	list.NextNumber = 1;
	list.guilds.clear();
	std::ifstream file(GetGuildFilePath(), std::ios::binary);
	SOLO_GUILD_FILE_HEAD head;
	if (!file.is_open() || !file.read(reinterpret_cast<char*>(&head), sizeof(head)) || head.magic != SOLO_GUILD_FILE_MAGIC)
	{
		return;
	}
	list.NextNumber = (head.NextNumber == 0) ? 1 : head.NextNumber;
	DWORD n = (head.count > SOLO_GUILD_MAX_COUNT) ? SOLO_GUILD_MAX_COUNT : head.count;
	SOLO_GUILD_DATA guild;
	for (DWORD i = 0; i < n && file.read(reinterpret_cast<char*>(&guild), sizeof(guild)); ++i)
	{
		guild.Name[sizeof(guild.Name) - 1] = 0;
		guild.Notice[sizeof(guild.Notice) - 1] = 0;
		guild.count = (guild.count > MAX_GUILD_MEMBER) ? MAX_GUILD_MEMBER : guild.count;
		for (int m = 0; m < guild.count; ++m)
		{
			guild.Members[m].Name[sizeof(guild.Members[m].Name) - 1] = 0;
		}
		if (guild.Name[0] == 0 || guild.count == 0)
		{
			continue;
		}
		list.guilds.push_back(guild);
		if (guild.Number >= list.NextNumber)
		{
			list.NextNumber = guild.Number + 1;
		}
	}
}

static bool SaveGuildList(const SoloGuildList& list)
{
	SOLO_GUILD_FILE_HEAD head;
	head.magic = SOLO_GUILD_FILE_MAGIC;
	head.NextNumber = list.NextNumber;
	head.count = (DWORD)list.guilds.size();
	return WriteSaveFile(GetGuildFilePath(), &head, sizeof(head), list.guilds.data(), list.guilds.size() * sizeof(SOLO_GUILD_DATA));
}

static SOLO_GUILD_DATA* FindGuild(SoloGuildList& list, const char* name)
{
	for (SOLO_GUILD_DATA& guild : list.guilds)
	{
		if (_stricmp(guild.Name, name) == 0)
		{
			return &guild;
		}
	}
	return nullptr;
}

// The guild of a character and its slot there (0 = master).
static SOLO_GUILD_DATA* FindMemberGuild(SoloGuildList& list, const char* name, int* slot)
{
	for (SOLO_GUILD_DATA& guild : list.guilds)
	{
		for (int m = 0; m < guild.count; ++m)
		{
			if (_stricmp(guild.Members[m].Name, name) == 0)
			{
				if (slot != nullptr)
				{
					*slot = m;
				}
				return &guild;
			}
		}
	}
	return nullptr;
}

static void RemoveGuildMember(SOLO_GUILD_DATA& guild, int slot)
{
	for (int m = slot; m < guild.count - 1; ++m)
	{
		guild.Members[m] = guild.Members[m + 1];
	}
	guild.count--;
	std::memset(&guild.Members[guild.count], 0, sizeof(guild.Members[guild.count]));
}

static void RemoveGuild(SoloGuildList& list, const SOLO_GUILD_DATA* guild)
{
	list.guilds.erase(list.guilds.begin() + (guild - list.guilds.data()));
}

// Server code of a member in game, -1 when offline (what the guild list shows).
static WORD GuildMemberServer(const char* name)
{
	for (int n = OBJECT_START_USER; n < MAX_OBJECT; ++n)
	{
		if (gObjIsConnectedGP(n) != 0 && _stricmp(gObj[n].Name, name) == 0)
		{
			return (WORD)gServerInfo.m_ServerCode;
		}
	}
	return (WORD)-1;
}

// What a DataServer sends when a member enters the game: the whole guild
// (C2:07:09, the GameServer adds it if it did not have it) and then the member
// itself (C1:07:05, which ties the character to it and draws the mark).
static void SendGuildMemberInfo(const SOLO_GUILD_DATA& guild, int slot)
{
	size_t size = sizeof(SDHP_GUILD_INFO_RECV) + guild.count * sizeof(SDHP_GUILD_MEMBER_INFO);
	std::vector<BYTE> buf(size, 0);
	auto* pInfo = reinterpret_cast<SDHP_GUILD_INFO_RECV*>(buf.data());
	pInfo->header.set(0x07, 0x09, (WORD)size);
	pInfo->GuildNumber = guild.Number;
	std::memcpy(pInfo->GuildName, guild.Name, sizeof(pInfo->GuildName));
	std::memcpy(pInfo->GuildMaster, guild.Members[0].Name, sizeof(pInfo->GuildMaster));
	std::memcpy(pInfo->Mark, guild.Mark, sizeof(pInfo->Mark));
	std::memcpy(pInfo->Notice, guild.Notice, sizeof(pInfo->Notice));
	pInfo->score = guild.Score;
	pInfo->count = guild.count;
	auto* lpList = reinterpret_cast<SDHP_GUILD_MEMBER_INFO*>(buf.data() + sizeof(SDHP_GUILD_INFO_RECV));
	for (int m = 0; m < guild.count; ++m)
	{
		std::memcpy(lpList[m].Name, guild.Members[m].Name, sizeof(lpList[m].Name));
		lpList[m].status = guild.Members[m].status;
		lpList[m].server = GuildMemberServer(guild.Members[m].Name);
	}
	gGuild.DGGuildInfoRecv(pInfo);

	SDHP_GUILD_MEMBER_INFO_RECV pMsg;
	std::memset(&pMsg, 0, sizeof(pMsg));
	pMsg.header.set(0x07, 0x05, sizeof(pMsg));
	std::memcpy(pMsg.GuildName, guild.Name, sizeof(pMsg.GuildName));
	std::memcpy(pMsg.Name, guild.Members[slot].Name, sizeof(pMsg.Name));
	pMsg.status = guild.Members[slot].status;
	pMsg.server = (WORD)gServerInfo.m_ServerCode;
	gGuild.DGGuildMemberInfoRecv(&pMsg);
}

// A deleted character leaves its guild; a deleted master takes the guild with
// it. The GameServer is told with flag 0 (nobody asked), so the members in game
// lose the guild as they would on a disband.
static void DropCharacterGuild(int index, const char* name)
{
	SoloGuildList list;
	LoadGuildList(list);
	int slot = -1;
	SOLO_GUILD_DATA* guild = FindMemberGuild(list, name, &slot);
	if (guild == nullptr)
	{
		return;
	}

	char GuildName[9];
	char Member[11];
	CopyGuildText(GuildName, guild->Name, sizeof(guild->Name));
	CopyGuildText(Member, guild->Members[slot].Name, sizeof(guild->Members[slot].Name));
	bool master = (slot == 0);
	if (master)
	{
		RemoveGuild(list, guild);
	}
	else
	{
		RemoveGuildMember(*guild, slot);
	}
	if (!SaveGuildList(list))
	{
		LogAdd(LOG_RED, "[SoloDataServer] Could not drop deleted character %s from guild %s", Member, GuildName);
		return;
	}
	if (g_SoloSaveEventCallback) g_SoloSaveEventCallback();

	if (master)
	{
		SDHP_GUILD_DELETE_RECV pMsg;
		std::memset(&pMsg, 0, sizeof(pMsg));
		pMsg.header.set(0x07, 0x01, sizeof(pMsg));
		pMsg.result = 1;
		pMsg.flag = 0;
		pMsg.index = (WORD)index;
		std::memcpy(pMsg.GuildName, GuildName, sizeof(pMsg.GuildName));
		std::memcpy(pMsg.Name, Member, sizeof(pMsg.Name));
		LogAdd(LOG_BLUE, "[SoloDataServer] Guild %s disbanded: its master %s was deleted", GuildName, Member);
		gGuild.DGGuildDeleteRecv(&pMsg);
	}
	else
	{
		SDHP_GUILD_MEMBER_DELETE_RECV pMsg;
		std::memset(&pMsg, 0, sizeof(pMsg));
		pMsg.header.set(0x07, 0x04, sizeof(pMsg));
		pMsg.result = 1;
		pMsg.flag = 0;
		pMsg.index = (WORD)index;
		std::memcpy(pMsg.GuildName, GuildName, sizeof(pMsg.GuildName));
		std::memcpy(pMsg.Name, Member, sizeof(pMsg.Name));
		LogAdd(LOG_BLUE, "[SoloDataServer] Deleted character %s left guild %s", Member, GuildName);
		gGuild.DGGuildMemberDeleteRecv(&pMsg);
	}
}

#if SOLO_MULTIPLAYER
static std::string GetItemSerialFilePath()
{
	return g_SaveDirectory + "/item_serial.dat";
}

static void LoadItemSerial()
{
	DWORD stored = 0;
	std::ifstream file(GetItemSerialFilePath(), std::ios::binary);
	if (file.is_open())
	{
		file.read(reinterpret_cast<char*>(&stored), sizeof(stored));
		if (file.gcount() != sizeof(stored))
		{
			stored = 0;
		}
	}

	DWORD now = static_cast<DWORD>(std::time(nullptr));
	g_ItemSerialLast = (stored > now) ? stored : now;
	g_ItemSerialReserved = g_ItemSerialLast;
}

static DWORD NextItemSerial()
{
	if (g_ItemSerialLast >= g_ItemSerialReserved)
	{
		DWORD reserve = g_ItemSerialLast + kItemSerialReserveBlock;
		if (WriteSaveFile(GetItemSerialFilePath(), &reserve, sizeof(reserve)))
		{
			g_ItemSerialReserved = reserve;
		}
		else
		{
			LogAdd(LOG_RED, "[SoloDataServer] Could not persist the item serial reservation; serials may repeat after a restart");
		}
	}
	return ++g_ItemSerialLast;
}
#endif

// Rewrites the Reset/GrandReset extension that follows the character record.
static bool WriteCharacterExtension(const std::string& charPath, const SOLO_CHARACTER_EXTENSION& ext)
{
#if SOLO_MULTIPLAYER
	SDHP_CHARACTER_INFO_SAVE_SEND saved;
	{
		std::ifstream file(charPath, std::ios::binary);
		if (!file.is_open())
		{
			return false;
		}
		file.read(reinterpret_cast<char*>(&saved), sizeof(saved));
		if (file.gcount() != sizeof(saved))
		{
			return false;
		}
	}
	return WriteSaveFile(charPath, &saved, sizeof(saved), &ext, sizeof(ext));
#else
	std::fstream file(charPath, std::ios::in | std::ios::out | std::ios::binary);
	if (!file.is_open())
	{
		return false;
	}
	file.seekp(sizeof(SDHP_CHARACTER_INFO_SAVE_SEND));
	file.write(reinterpret_cast<const char*>(&ext), sizeof(ext));
	return true;
#endif
}

// The character list stores 5 bytes per worn item, but a saved item is 10.
// DGCharacterListRecv rebuilds the item index as
//   byte0 + ((byte2 & 0x80) * 2) + ((byte4 & 0xF0) * 32)
// and reads the level from byte1 and excellent bits from byte2 & 0x3F.
// Those fields live in DB bytes 0, 1, 7 and 9. Copying the first 5 DB bytes
// keeps the low index and then treats durability and the serial as the rest,
// so the select screen draws a different model than the one worn in game.
static void PackCharacterListItem(const BYTE* dbItem, BYTE* preview)
{
	if (dbItem[0] == 0xFF && (dbItem[7] & 0x80) == 0x80 && (dbItem[9] & 0xF0) == 0xF0)
	{
		std::memset(preview, 0xFF, 5);
		return;
	}

	preview[0] = dbItem[0];
	preview[1] = dbItem[1];
	preview[2] = (BYTE)((dbItem[7] & 0x80) | (dbItem[7] & 0x3F));
	preview[3] = 0;
	preview[4] = (BYTE)(dbItem[9] & 0xF0);
}

static void PackCharacterListEquipment(const BYTE inventory[][MAX_ITEM_BYTE_SIZE], BYTE equipment[60])
{
	std::memset(equipment, 0xFF, 60);
	for (int s = 0; s < 9; ++s)
	{
		PackCharacterListItem(inventory[s], &equipment[s * 5]);
	}
}

// Saved characters already have the truncated preview. Rebuild it from the
// full inventory so the select screen matches without another equipment change.
static void RefreshCharacterListEquipment(const char* name, BYTE equipment[60])
{
	std::ifstream file(GetCharacterFilePath(name), std::ios::binary);
	if (!file.is_open())
	{
		return;
	}

	SDHP_CHARACTER_INFO_SAVE_SEND saved;
	file.read(reinterpret_cast<char*>(&saved), sizeof(saved));
	if (file.gcount() != sizeof(saved))
	{
		return;
	}

	PackCharacterListEquipment(saved.Inventory, equipment);
}

static bool LoadAccountData(const char* account, SOLO_ACCOUNT_DATA& data)
{
	std::memset(&data, 0, sizeof(data));
	std::memcpy(data.account, account, sizeof(data.account));
	data.account[sizeof(data.account) - 1] = '\0';

	auto sanitizeAccountData = [](SOLO_ACCOUNT_DATA& d) {
		if (d.characterCount > 5)
		{
			d.characterCount = 0;
		}
		d.account[sizeof(d.account) - 1] = '\0';
		for (int i = 0; i < 5; ++i)
		{
			d.characters[i].name[sizeof(d.characters[i].name) - 1] = '\0';
			if (d.characters[i].slot > 4)
			{
				d.characters[i].slot = static_cast<BYTE>(i);
			}
		}
	};

	std::string path = GetAccountFilePath(account);
	std::ifstream file(path, std::ios::binary);
	if (!file.is_open())
	{
#if SOLO_MULTIPLAYER
		// A missing account file is an empty account. (The solo fallback below
		// would hand another player's characters to every new account.)
		return false;
#else
		// Fallback: in single-player solo mode, if the user typed a different account name
		// look for any existing account_*.dat file in saves directory.
		std::error_code ec;
		for (const auto& entry : fs::directory_iterator(g_SaveDirectory, ec))
		{
			if (!entry.is_regular_file()) continue;
			std::string fname = entry.path().filename().string();
			if (fname.rfind("account_", 0) == 0 && fname.rfind(".dat") == fname.length() - 4)
			{
				std::ifstream fallbackFile(entry.path(), std::ios::binary);
				if (fallbackFile.is_open())
				{
					fallbackFile.read(reinterpret_cast<char*>(&data), sizeof(data));
					if (fallbackFile.gcount() > 0)
					{
						LogAdd(LOG_BLUE, "[SoloDataServer] Using existing account save '%s' for login '%s'", fname.c_str(), account);
						std::memcpy(data.account, account, sizeof(data.account));
						sanitizeAccountData(data);
						return true;
					}
				}
			}
		}
		return false;
#endif
	}

	file.read(reinterpret_cast<char*>(&data), sizeof(data));
	if (file.gcount() > 0)
	{
		sanitizeAccountData(data);
		return true;
	}
	return false;
}

static bool SaveAccountData(const SOLO_ACCOUNT_DATA& data)
{
	return WriteSaveFile(GetAccountFilePath(data.account), &data, sizeof(data));
}

void SoloDataServer_Init(const std::string& saveDir)
{
	g_SaveDirectory = saveDir;
	std::error_code ec;
	fs::create_directories(g_SaveDirectory, ec);
#if SOLO_MULTIPLAYER
	LoadItemSerial();
#endif
	LogAdd(LOG_BLUE, "[SoloDataServer] Initialized storage at %s", g_SaveDirectory.c_str());
}

void SoloJoinServer_ProcessPacket(BYTE* lpMsg, int size)
{
	BYTE head = (lpMsg[0] == 0xC1) ? lpMsg[2] : lpMsg[3];

	switch (head)
	{
		case 0x00: // Server info
		{
			break;
		}

		case 0x01: // Connect account
		{
			auto* lpSend = reinterpret_cast<SDHP_CONNECT_ACCOUNT_SEND*>(lpMsg);

			// Zeroed so BlockCode/PersonalCode are never stack garbage
			// (a non-zero BlockCode rejects the login with code 5).
			SDHP_CONNECT_ACCOUNT_RECV pMsg;
			std::memset(&pMsg, 0, sizeof(pMsg));
			pMsg.header.set(0x01, sizeof(pMsg));
			pMsg.index = lpSend->index;
			std::memcpy(pMsg.account, lpSend->account, sizeof(pMsg.account));
			pMsg.result = 1; // 1 = Login success
			pMsg.AccountLevel = 0;

#if SOLO_MULTIPLAYER
			// The host authenticated the user and bound the account to this
			// session; the account/password in the client packet are ignored
			// (the web client always sends "solo"/"solo").
			const char* bound = SoloSession_GetAccount(lpSend->index);
			if (bound == nullptr)
			{
				pMsg.result = 0; // client shows a login failure
				LogAdd(LOG_RED, "[SoloJoinServer] Login refused for index %d: no account bound", lpSend->index);
			}
			else if (AccountIsOnline(bound, lpSend->index))
			{
				pMsg.result = 3; // account already connected
				LogAdd(LOG_RED, "[SoloJoinServer] Login refused for index %d: account %s already online", lpSend->index, bound);
			}
			else
			{
				std::memset(pMsg.account, 0, sizeof(pMsg.account));
				std::memcpy(pMsg.account, bound, strnlen(bound, sizeof(pMsg.account) - 1));
				LogAdd(LOG_GREEN, "[SoloJoinServer] Account login approved: %s (index %d)", pMsg.account, lpSend->index);
			}
#else
			LogAdd(LOG_GREEN, "[SoloJoinServer] Account login approved: %s", lpSend->account);
#endif
			JGConnectAccountRecv(&pMsg);
			break;
		}

		case 0x02: // Disconnect account
		{
			break;
		}

		case 0x03: // Account level
		{
			auto* lpSend = reinterpret_cast<SDHP_ACCOUNT_LEVEL_SEND*>(lpMsg);

			SDHP_ACCOUNT_LEVEL_RECV pMsg;
			pMsg.header.set(0x03, sizeof(pMsg));
			pMsg.index = lpSend->index;
			std::memcpy(pMsg.account, lpSend->account, sizeof(pMsg.account));
			pMsg.AccountLevel = 0;
			std::memset(pMsg.AccountExpireDate, 0, sizeof(pMsg.AccountExpireDate));

			JGAccountLevelRecv(&pMsg);
			break;
		}
	}
}

void SoloDataServer_ProcessPacket(BYTE* lpMsg, int size)
{
	BYTE head = (lpMsg[0] == 0xC1) ? lpMsg[2] : lpMsg[3];
	BYTE subhead = (lpMsg[0] == 0xC1) ? lpMsg[3] : lpMsg[4];

	switch (head)
	{
		case 0x00: // Server info
		{
			break;
		}

		case 0x01: // Character operations
		{
			switch (subhead)
			{
				case 0x00: // Character list request
				{
					auto* lpSend = reinterpret_cast<SDHP_CHARACTER_LIST_SEND*>(lpMsg);

					SOLO_ACCOUNT_DATA accData;
					LoadAccountData(lpSend->account, accData);
					if (accData.characterCount > 5)
					{
						accData.characterCount = 0;
					}

					BYTE sendBuffer[sizeof(SDHP_CHARACTER_LIST_RECV) + 5 * sizeof(SDHP_CHARACTER_LIST)];
					std::memset(sendBuffer, 0, sizeof(sendBuffer));

					auto* pListRecv = reinterpret_cast<SDHP_CHARACTER_LIST_RECV*>(sendBuffer);
					pListRecv->header.set(0x01, 0x00, static_cast<WORD>(sizeof(SDHP_CHARACTER_LIST_RECV) + accData.characterCount * sizeof(SDHP_CHARACTER_LIST)));
					pListRecv->index = lpSend->index;
					std::memcpy(pListRecv->account, lpSend->account, sizeof(pListRecv->account));
					pListRecv->count = accData.characterCount;

					auto* pEntries = reinterpret_cast<SDHP_CHARACTER_LIST*>(sendBuffer + sizeof(SDHP_CHARACTER_LIST_RECV));
					for (int i = 0; i < accData.characterCount; ++i)
					{
						pEntries[i].slot = (accData.characters[i].slot < 5) ? accData.characters[i].slot : static_cast<BYTE>(i);
						std::memcpy(pEntries[i].name, accData.characters[i].name, sizeof(pEntries[i].name));
						pEntries[i].name[sizeof(pEntries[i].name) - 1] = '\0';
						pEntries[i].level = accData.characters[i].level;
						pEntries[i].Class = accData.characters[i].Class;
						pEntries[i].CtlCode = accData.characters[i].CtlCode;
						std::memcpy(pEntries[i].Inventory, accData.characters[i].equipment, sizeof(pEntries[i].Inventory));
						RefreshCharacterListEquipment(accData.characters[i].name, pEntries[i].Inventory);
					}

					LogAdd(LOG_BLUE, "[SoloDataServer] Sent character list (%d chars) for account: %s", accData.characterCount, lpSend->account);
					DGCharacterListRecv(pListRecv);
					break;
				}

				case 0x01: // Character create
				{
					auto* lpSend = reinterpret_cast<SDHP_CHARACTER_CREATE_SEND*>(lpMsg);

					SOLO_ACCOUNT_DATA accData;
					LoadAccountData(lpSend->account, accData);

					BYTE result = 0;
					BYTE slot = 0;
					bool allowed = true;

#if SOLO_MULTIPLAYER
					if (!SoloIsValidSaveName(lpSend->account) || !SoloIsValidSaveName(lpSend->name))
					{
						allowed = false;
						LogAdd(LOG_RED, "[SoloDataServer] Character create refused: invalid name for account index %d", lpSend->index);
					}
					else if (CharacterNameExists(lpSend->name))
					{
						allowed = false;
						LogAdd(LOG_RED, "[SoloDataServer] Character create refused: name %s already exists", lpSend->name);
					}
#endif

					if (allowed && accData.characterCount < 5)
					{
						// Find next free slot
						bool usedSlots[5] = { false };
						for (int i = 0; i < accData.characterCount; ++i)
						{
							if (accData.characters[i].slot < 5)
							{
								usedSlots[accData.characters[i].slot] = true;
							}
						}

						for (BYTE s = 0; s < 5; ++s)
						{
							if (!usedSlots[s])
							{
								slot = s;
								break;
							}
						}

						int idx = accData.characterCount++;
						std::memcpy(accData.characters[idx].name, lpSend->name, sizeof(accData.characters[idx].name));
						accData.characters[idx].slot = slot;
						accData.characters[idx].level = 1;
						accData.characters[idx].Class = lpSend->Class;
						accData.characters[idx].CtlCode = 0;
						std::memset(accData.characters[idx].equipment, 0xFF, sizeof(accData.characters[idx].equipment));

#if !SOLO_MULTIPLAYER
						SaveAccountData(accData);
#endif

						// Create initial character save
						SDHP_CHARACTER_INFO_SAVE_SEND initChar;
						std::memset(&initChar, 0, sizeof(initChar));
						initChar.header.set(0x01, 0x04, sizeof(initChar));
						initChar.index = lpSend->index;
						std::memcpy(initChar.account, lpSend->account, sizeof(initChar.account));
						std::memcpy(initChar.name, lpSend->name, sizeof(initChar.name));
						initChar.Level = 1;
						initChar.Class = lpSend->Class;
						initChar.LevelUpPoint = 0;
						initChar.Experience = 0;
						initChar.Money = 1000;

						// lpSend->Class is the DB class (DW 0, DK 16, FE 32, MG 48): the class index is Class / 16.
						int classIdx = (lpSend->Class / 16) % MAX_CLASS;
						initChar.Strength = gDefaultClassInfo.m_DefaultClassInfo[classIdx].Strength;
						initChar.Dexterity = gDefaultClassInfo.m_DefaultClassInfo[classIdx].Dexterity;
						initChar.Vitality = gDefaultClassInfo.m_DefaultClassInfo[classIdx].Vitality;
						initChar.Energy = gDefaultClassInfo.m_DefaultClassInfo[classIdx].Energy;
						initChar.Life = static_cast<DWORD>(gDefaultClassInfo.m_DefaultClassInfo[classIdx].MaxLife);
						initChar.MaxLife = static_cast<DWORD>(gDefaultClassInfo.m_DefaultClassInfo[classIdx].MaxLife);
						initChar.Mana = static_cast<DWORD>(gDefaultClassInfo.m_DefaultClassInfo[classIdx].MaxMana);
						initChar.MaxMana = static_cast<DWORD>(gDefaultClassInfo.m_DefaultClassInfo[classIdx].MaxMana);
						initChar.BP = 20;
						initChar.MaxBP = 20;

						initChar.Map = (classIdx == CLASS_FE) ? 3 : 0;
						initChar.X = (classIdx == CLASS_FE) ? 175 : 125;
						initChar.Y = (classIdx == CLASS_FE) ? 115 : 125;
						initChar.Dir = 3;

						std::memset(initChar.Inventory, 0xFF, sizeof(initChar.Inventory));
						std::memset(initChar.Skill, 0xFF, sizeof(initChar.Skill));
						std::memset(initChar.Quest, 0xFF, sizeof(initChar.Quest));

						std::string charPath = GetCharacterFilePath(lpSend->name);
						SOLO_CHARACTER_EXTENSION ext = { 0, 0 };
#if SOLO_MULTIPLAYER
						// Character file first, then the account list: a slot only
						// appears once its character can actually be loaded.
						if (!WriteSaveFile(charPath, &initChar, sizeof(initChar), &ext, sizeof(ext)))
						{
							LogAdd(LOG_RED, "[SoloDataServer] Character create failed: cannot write %s", charPath.c_str());
						}
						else if (!SaveAccountData(accData))
						{
							std::error_code ec;
							fs::remove(charPath, ec);
							LogAdd(LOG_RED, "[SoloDataServer] Character create failed: cannot write account %s", lpSend->account);
						}
						else
						{
							result = 1;
						}
#else
						WriteSaveFile(charPath, &initChar, sizeof(initChar), &ext, sizeof(ext));
						result = 1;
#endif

						if (result == 1)
						{
							LogAdd(LOG_GREEN, "[SoloDataServer] Character created: %s, class %d, slot %d", lpSend->name, lpSend->Class, slot);
							if (g_SoloSaveEventCallback) g_SoloSaveEventCallback();
						}
					}

					SDHP_CHARACTER_CREATE_RECV pMsg;
					pMsg.header.set(0x01, 0x01, sizeof(pMsg));
					pMsg.index = lpSend->index;
					std::memcpy(pMsg.account, lpSend->account, sizeof(pMsg.account));
					std::memcpy(pMsg.name, lpSend->name, sizeof(pMsg.name));
					pMsg.result = result;
					pMsg.slot = slot;
					std::memset(pMsg.equipment, 0xFF, sizeof(pMsg.equipment));

					DGCharacterCreateRecv(&pMsg);
					break;
				}

				case 0x02: // Character delete
				{
					auto* lpSend = reinterpret_cast<SDHP_CHARACTER_DELETE_SEND*>(lpMsg);

					SOLO_ACCOUNT_DATA accData;
					LoadAccountData(lpSend->account, accData);

					int foundIndex = -1;
					for (int i = 0; i < accData.characterCount; ++i)
					{
						if (std::strcmp(accData.characters[i].name, lpSend->name) == 0)
						{
							foundIndex = i;
							break;
						}
					}

#if SOLO_MULTIPLAYER
					bool deleted = false;
#endif
					if (foundIndex >= 0)
					{
						for (int i = foundIndex; i < accData.characterCount - 1; ++i)
						{
							accData.characters[i] = accData.characters[i + 1];
						}
						accData.characterCount--;
#if SOLO_MULTIPLAYER
						// Account list first, then the character file. If the list
						// cannot be written the character stays listed and on disk:
						// removing only the file would free a name this account
						// still lists, so another account could create and own it.
						if (SaveAccountData(accData))
						{
							deleted = true;
							std::error_code ec;
							fs::remove(GetCharacterFilePath(lpSend->name), ec);
							fs::remove(GetOptionFilePath(lpSend->name), ec);
							LogAdd(LOG_BLUE, "[SoloDataServer] Character deleted: %s", lpSend->name);
							if (g_SoloSaveEventCallback) g_SoloSaveEventCallback();
							DropCharacterGuild(lpSend->index, lpSend->name);
						}
						else
						{
							LogAdd(LOG_RED, "[SoloDataServer] Character delete failed: cannot write account %s", lpSend->account);
						}
#else
						SaveAccountData(accData);

						std::error_code ec;
						fs::remove(GetCharacterFilePath(lpSend->name), ec);
						fs::remove(GetOptionFilePath(lpSend->name), ec);
						LogAdd(LOG_BLUE, "[SoloDataServer] Character deleted: %s", lpSend->name);
						if (g_SoloSaveEventCallback) g_SoloSaveEventCallback();
						DropCharacterGuild(lpSend->index, lpSend->name);
#endif
					}

					SDHP_CHARACTER_DELETE_RECV pMsg;
					pMsg.header.set(0x01, 0x02, sizeof(pMsg));
					pMsg.index = lpSend->index;
					std::memcpy(pMsg.account, lpSend->account, sizeof(pMsg.account));
#if SOLO_MULTIPLAYER
					pMsg.result = deleted ? 1 : 0; // only characters of this account, and only once on disk
#else
					pMsg.result = 1;
#endif

					DGCharacterDeleteRecv(&pMsg);
					break;
				}

				case 0x03: // Character info load
				{
					auto* lpSend = reinterpret_cast<SDHP_CHARACTER_INFO_SEND*>(lpMsg);

					SDHP_CHARACTER_INFO_RECV pRecv;
					std::memset(&pRecv, 0, sizeof(pRecv));
					pRecv.header.set(0x01, 0x03, sizeof(pRecv));
					pRecv.index = lpSend->index;
					std::memcpy(pRecv.account, lpSend->account, sizeof(pRecv.account));
					std::memcpy(pRecv.name, lpSend->name, sizeof(pRecv.name));
					pRecv.result = 0;

					std::string charPath = GetCharacterFilePath(lpSend->name);

#if SOLO_MULTIPLAYER
					// Only a character listed in the requesting account, and not
					// already in game on another session, may be loaded.
					{
						bool listed = false;
						SOLO_ACCOUNT_DATA owner;
						if (LoadAccountData(lpSend->account, owner))
						{
							for (int i = 0; i < owner.characterCount; ++i)
							{
								if (std::strcmp(owner.characters[i].name, lpSend->name) == 0)
								{
									listed = true;
									break;
								}
							}
						}

						if (!listed)
						{
							LogAdd(LOG_RED, "[SoloDataServer] Character load refused: %s is not owned by account %s", lpSend->name, lpSend->account);
							charPath.clear();
						}
						else if (CharacterIsOnline(lpSend->name, lpSend->index))
						{
							LogAdd(LOG_RED, "[SoloDataServer] Character load refused: %s is already online", lpSend->name);
							charPath.clear();
						}
					}
#endif

					std::ifstream file(charPath, std::ios::binary);
					if (!charPath.empty() && file.is_open())
					{
						SDHP_CHARACTER_INFO_SAVE_SEND saved;
						file.read(reinterpret_cast<char*>(&saved), sizeof(saved));
						bool recordOk = file.gcount() == sizeof(saved);
#if SOLO_MULTIPLAYER
						// Defence in depth: the record names its owner. A stale
						// account listing must never open another account's file.
						if (recordOk && !SameAccountName(saved.account, sizeof(saved.account), lpSend->account, sizeof(lpSend->account)))
						{
							LogAdd(LOG_RED, "[SoloDataServer] Character load refused: %s belongs to another account than %s", lpSend->name, lpSend->account);
							recordOk = false;
						}
#endif
						if (recordOk)
						{
							pRecv.result = 1;
							pRecv.Class = saved.Class;
							pRecv.Level = (saved.Level == 0) ? 1 : saved.Level;
							pRecv.LevelUpPoint = saved.LevelUpPoint;
							pRecv.Experience = saved.Experience;
							pRecv.Money = saved.Money;
							pRecv.Strength = (saved.Strength == 0) ? 18 : saved.Strength;
							pRecv.Dexterity = (saved.Dexterity == 0) ? 18 : saved.Dexterity;
							pRecv.Vitality = (saved.Vitality == 0) ? 15 : saved.Vitality;
							pRecv.Energy = (saved.Energy == 0) ? 15 : saved.Energy;
							pRecv.MaxLife = (saved.MaxLife == 0) ? 100 : saved.MaxLife;
							pRecv.Life = (saved.Life == 0) ? pRecv.MaxLife : saved.Life;
							pRecv.MaxMana = (saved.MaxMana == 0) ? 50 : saved.MaxMana;
							pRecv.Mana = (saved.Mana == 0) ? pRecv.MaxMana : saved.Mana;
							pRecv.BP = saved.BP;
							pRecv.MaxBP = saved.MaxBP;
							std::memcpy(pRecv.Inventory, saved.Inventory, sizeof(pRecv.Inventory));
							std::memcpy(pRecv.Skill, saved.Skill, sizeof(pRecv.Skill));
							pRecv.Map = (saved.Map > 30) ? 0 : saved.Map;
							pRecv.X = (saved.X == 0 && saved.Y == 0) ? 125 : saved.X;
							pRecv.Y = (saved.X == 0 && saved.Y == 0) ? 125 : saved.Y;
							pRecv.Dir = saved.Dir;
							pRecv.PKCount = saved.PKCount;
							pRecv.PKLevel = saved.PKLevel;
							pRecv.PKTime = saved.PKTime;
							pRecv.CtlCode = 0;
							std::memcpy(pRecv.Quest, saved.Quest, sizeof(pRecv.Quest));
							pRecv.FruitAddPoint = saved.FruitAddPoint;
							pRecv.FruitSubPoint = saved.FruitSubPoint;
							std::memcpy(pRecv.Effect, saved.Effect, sizeof(pRecv.Effect));
							pRecv.Reset = 0;
							pRecv.GrandReset = 0;

							SOLO_CHARACTER_EXTENSION ext;
							if (file.read(reinterpret_cast<char*>(&ext), sizeof(ext)) && file.gcount() == sizeof(ext))
							{
								pRecv.Reset = ext.Reset;
								pRecv.GrandReset = ext.GrandReset;
							}

							LogAdd(LOG_GREEN, "[SoloDataServer] Loaded character: %s (Lv: %d, Reset: %d, GrandReset: %d, Map: %d, X: %d, Y: %d)",
								lpSend->name, pRecv.Level, pRecv.Reset, pRecv.GrandReset, pRecv.Map, pRecv.X, pRecv.Y);
						}
						else if (file.gcount() != sizeof(saved))
						{
							LogAdd(LOG_RED, "[SoloDataServer] Character save size mismatch for %s (read %d, expected %d)", lpSend->name, (int)file.gcount(), (int)sizeof(saved));
						}
					}

					DGCharacterInfoRecv(&pRecv);
					break;
				}

				case 0x04: // Character info save
				{
					auto* lpSave = reinterpret_cast<SDHP_CHARACTER_INFO_SAVE_SEND*>(lpMsg);

					std::string charPath = GetCharacterFilePath(lpSave->name);

					// Preserve existing extension if present
					SOLO_CHARACTER_EXTENSION ext = { 0, 0 };
#if SOLO_MULTIPLAYER
					bool foreign = false;
#endif
					{
						std::ifstream curFile(charPath, std::ios::binary);
						if (curFile.is_open())
						{
#if SOLO_MULTIPLAYER
							// Never overwrite a record that names another account.
							char stored[sizeof(lpSave->account)] = { 0 };
							curFile.seekg(offsetof(SDHP_CHARACTER_INFO_SAVE_SEND, account));
							curFile.read(stored, sizeof(stored));
							if (curFile.gcount() == sizeof(stored) && !SameAccountName(stored, sizeof(stored), lpSave->account, sizeof(lpSave->account)))
							{
								foreign = true;
							}
							curFile.clear();
#endif
							curFile.seekg(sizeof(SDHP_CHARACTER_INFO_SAVE_SEND));
							curFile.read(reinterpret_cast<char*>(&ext), sizeof(ext));
						}
					}

#if SOLO_MULTIPLAYER
					if (foreign)
					{
						LogAdd(LOG_RED, "[SoloDataServer] Character save refused: %s belongs to another account than %s", lpSave->name, lpSave->account);
						break;
					}
#endif

					if (WriteSaveFile(charPath, lpSave, sizeof(*lpSave), &ext, sizeof(ext)))
					{
						LogAdd(LOG_BLUE, "[SoloDataServer] Saved character: %s (Reset: %d, GrandReset: %d)", lpSave->name, ext.Reset, ext.GrandReset);
					}
					else
					{
						LogAdd(LOG_RED, "[SoloDataServer] Could not save character %s", lpSave->name);
					}

					// Update cached character info in account file
					SOLO_ACCOUNT_DATA accData;
					if (LoadAccountData(lpSave->account, accData))
					{
						for (int i = 0; i < accData.characterCount; ++i)
						{
							if (std::strcmp(accData.characters[i].name, lpSave->name) == 0)
							{
								accData.characters[i].level = lpSave->Level;
								accData.characters[i].Class = lpSave->Class;
								PackCharacterListEquipment(lpSave->Inventory, accData.characters[i].equipment);
								break;
							}
						}
						SaveAccountData(accData);
					}

					if (g_SoloSaveEventCallback)
					{
						g_SoloSaveEventCallback();
					}
					break;
				}
			}
			break;
		}

		case 0x02: // Items / Warehouse
		{
			switch (subhead)
			{
				case 0x00: // Create item (drop / chaos box / inventory grant)
				{
					auto* lpSend = reinterpret_cast<SDHP_CREATE_ITEM_SEND*>(lpMsg);

					SDHP_CREATE_ITEM_RECV pRecv;
					std::memset(&pRecv, 0, sizeof(pRecv));
					pRecv.header.set(0x02, 0x00, sizeof(pRecv));
					pRecv.index = lpSend->index;
					std::memcpy(pRecv.account, lpSend->account, sizeof(pRecv.account));
					pRecv.X = lpSend->X;
					pRecv.Y = lpSend->Y;
					pRecv.Map = lpSend->Map;
#if SOLO_MULTIPLAYER
					pRecv.Serial = NextItemSerial();
#else
					static DWORD s_itemSerial = static_cast<DWORD>(std::time(nullptr));
					pRecv.Serial = ++s_itemSerial;
#endif
					pRecv.ItemIndex = lpSend->ItemIndex;
					pRecv.Level = lpSend->Level;
					pRecv.Dur = lpSend->Dur;
					pRecv.SkillOption = lpSend->SkillOption;
					pRecv.LuckOption = lpSend->LuckOption;
					pRecv.AddOption = lpSend->AddOption;
					pRecv.ExceOption = lpSend->ExceOption;
					pRecv.LootIndex = lpSend->LootIndex;

					DGCreateItemRecv(&pRecv);
					break;
				}

				case 0x01: // Inventory save
				{
					auto* lpSave = reinterpret_cast<SDHP_INVENTORY_ITEM_SAVE_SEND*>(lpMsg);
					std::string charPath = GetCharacterFilePath(lpSave->name);
					std::ifstream inFile(charPath, std::ios::binary);
					if (inFile.is_open())
					{
						SDHP_CHARACTER_INFO_SAVE_SEND saved;
						inFile.read(reinterpret_cast<char*>(&saved), sizeof(saved));
						bool haveRecord = (inFile.gcount() == sizeof(saved));

						// Keep the Reset/GrandReset extension that follows the record;
						// rewriting only the record used to reset both to 0.
						SOLO_CHARACTER_EXTENSION ext = { 0, 0 };
						if (haveRecord)
						{
							inFile.read(reinterpret_cast<char*>(&ext), sizeof(ext));
							if (inFile.gcount() != sizeof(ext))
							{
								ext = { 0, 0 };
							}
						}
						inFile.close();

						if (haveRecord)
						{
							std::memcpy(saved.Inventory, lpSave->Inventory, sizeof(saved.Inventory));
							if (!WriteSaveFile(charPath, &saved, sizeof(saved), &ext, sizeof(ext)))
							{
								LogAdd(LOG_RED, "[SoloDataServer] Could not save inventory of %s", lpSave->name);
							}
						}
					}

					SOLO_ACCOUNT_DATA accData;
					if (LoadAccountData(lpSave->account, accData))
					{
						for (int i = 0; i < accData.characterCount; ++i)
						{
							if (std::strcmp(accData.characters[i].name, lpSave->name) == 0)
							{
								PackCharacterListEquipment(lpSave->Inventory, accData.characters[i].equipment);
								break;
							}
						}
						SaveAccountData(accData);
						if (g_SoloSaveEventCallback) g_SoloSaveEventCallback();
					}
					break;
				}

				case 0x02: // Warehouse info request
				{
					auto* lpSend = reinterpret_cast<SDHP_WAREHOUSE_ITEM_SEND*>(lpMsg);

					SDHP_WAREHOUSE_ITEM_RECV pRecv;
					std::memset(&pRecv, 0, sizeof(pRecv));
					pRecv.header.set(0x02, 0x02, sizeof(pRecv));
					pRecv.index = lpSend->index;
					std::memcpy(pRecv.account, lpSend->account, sizeof(pRecv.account));
					std::memset(pRecv.WarehouseItem, 0xFF, sizeof(pRecv.WarehouseItem));
					pRecv.WarehouseMoney = 0;
					pRecv.WarehousePassword = 0;

					std::string whPath = GetWarehouseFilePath(lpSend->account);
					std::ifstream file(whPath, std::ios::binary);
					if (file.is_open())
					{
						SDHP_WAREHOUSE_ITEM_SAVE_SEND savedWh;
						file.read(reinterpret_cast<char*>(&savedWh), sizeof(savedWh));
						if (file.gcount() == sizeof(savedWh))
						{
							std::memcpy(pRecv.WarehouseItem, savedWh.WarehouseItem, sizeof(pRecv.WarehouseItem));
							pRecv.WarehouseMoney = savedWh.WarehouseMoney;
							pRecv.WarehousePassword = static_cast<WORD>(savedWh.WarehousePassword);
						}
						else if (file.gcount() == sizeof(SDHP_WAREHOUSE_ITEM_RECV))
						{
							file.seekg(0);
							file.read(reinterpret_cast<char*>(&pRecv), sizeof(pRecv));
							pRecv.header.set(0x02, 0x02, sizeof(pRecv));
							pRecv.index = lpSend->index;
						}
					}

					gWarehouse.DGWarehouseItemRecv(&pRecv);
					break;
				}

				case 0x04: // Warehouse save
				{
					auto* lpSave = reinterpret_cast<SDHP_WAREHOUSE_ITEM_SAVE_SEND*>(lpMsg);
					std::string whPath = GetWarehouseFilePath(lpSave->account);
					if (WriteSaveFile(whPath, lpSave, sizeof(*lpSave)))
					{
						LogAdd(LOG_BLUE, "[SoloDataServer] Warehouse saved for %s", lpSave->account);
						if (g_SoloSaveEventCallback) g_SoloSaveEventCallback();
					}
					break;
				}
			}
			break;
		}

		case 0x03: // Option data
		{
			switch (subhead)
			{
				case 0x00: // Option data load
				{
					auto* lpSend = reinterpret_cast<SDHP_OPTION_DATA_SEND*>(lpMsg);
					SDHP_OPTION_DATA_RECV pRecv;
					std::memset(&pRecv, 0, sizeof(pRecv));
					pRecv.header.set(0x03, 0x00, sizeof(pRecv));
					pRecv.index = lpSend->index;
					std::memcpy(pRecv.account, lpSend->account, sizeof(pRecv.account));
					std::memcpy(pRecv.name, lpSend->name, sizeof(pRecv.name));
					std::memset(pRecv.SkillKey, 0xFF, sizeof(pRecv.SkillKey));
					pRecv.GameOption = 0;
					pRecv.QKey = 0;
					pRecv.WKey = 0;
					pRecv.EKey = 0;
					pRecv.ChatWindow = 0;

					std::string optPath = GetOptionFilePath(lpSend->name);
					if (!optPath.empty())
					{
						std::ifstream file(optPath, std::ios::binary);
						SOLO_OPTION_DATA opt;
						if (file.is_open() && file.read(reinterpret_cast<char*>(&opt), sizeof(opt)))
						{
							std::memcpy(pRecv.SkillKey, opt.SkillKey, sizeof(pRecv.SkillKey));
							pRecv.GameOption = opt.GameOption;
							pRecv.QKey = opt.QKey;
							pRecv.WKey = opt.WKey;
							pRecv.EKey = opt.EKey;
							pRecv.ChatWindow = opt.ChatWindow;
						}
					}

					DGOptionDataRecv(&pRecv);
					break;
				}

				case 0x01: // Option data save
				{
					auto* lpSave = reinterpret_cast<SDHP_OPTION_DATA_SAVE_SEND*>(lpMsg);
					SOLO_OPTION_DATA opt;
					std::memcpy(opt.SkillKey, lpSave->SkillKey, sizeof(opt.SkillKey));
					opt.GameOption = lpSave->GameOption;
					opt.QKey = lpSave->QKey;
					opt.WKey = lpSave->WKey;
					opt.EKey = lpSave->EKey;
					opt.ChatWindow = lpSave->ChatWindow;

					// Only for a character on disk: a save racing a delete must not
					// leave an orphan option file behind.
					std::error_code ec;
					std::string charPath = GetCharacterFilePath(lpSave->name);
					if (!charPath.empty() && fs::exists(charPath, ec) && WriteSaveFile(GetOptionFilePath(lpSave->name), &opt, sizeof(opt)))
					{
						if (g_SoloSaveEventCallback) g_SoloSaveEventCallback();
					}
					break;
				}

				case 0x02: // Reset info save (GDResetInfoSaveSend)
				{
					auto* lpSave = reinterpret_cast<SDHP_RESET_INFO_SAVE_SEND*>(lpMsg);
					std::string charPath = GetCharacterFilePath(lpSave->name);

					SOLO_CHARACTER_EXTENSION ext = { 0, 0 };
					{
						std::ifstream curFile(charPath, std::ios::binary);
						if (curFile.is_open())
						{
							curFile.seekg(sizeof(SDHP_CHARACTER_INFO_SAVE_SEND));
							curFile.read(reinterpret_cast<char*>(&ext), sizeof(ext));
						}
					}
					ext.Reset = lpSave->Reset;

					if (WriteCharacterExtension(charPath, ext))
					{
						LogAdd(LOG_BLUE, "[SoloDataServer] Saved Reset info for %s: %d", lpSave->name, ext.Reset);
						if (g_SoloSaveEventCallback) g_SoloSaveEventCallback();
					}
					break;
				}

				case 0x03: // Grand Reset info save (GDGrandResetInfoSaveSend)
				{
					auto* lpSave = reinterpret_cast<SDHP_GRAND_RESET_INFO_SAVE_SEND*>(lpMsg);
					std::string charPath = GetCharacterFilePath(lpSave->name);

					SOLO_CHARACTER_EXTENSION ext = { 0, 0 };
					ext.Reset = lpSave->Reset;
					ext.GrandReset = lpSave->GrandReset;

					if (WriteCharacterExtension(charPath, ext))
					{
						LogAdd(LOG_BLUE, "[SoloDataServer] Saved GrandReset info for %s: Reset=%d, GrandReset=%d", lpSave->name, ext.Reset, ext.GrandReset);
						if (g_SoloSaveEventCallback) g_SoloSaveEventCallback();
					}
					break;
				}
			}
			break;
		}

		case 0x04: // Golden Archer (GoldenArcher.cpp) and its Bingo (GoldenArcherBingo.cpp)
		{
			switch (subhead)
			{
				case 0x00: // Values load, on every character load. The reply also
				{          // switches the client to its Golden Archer window.
					auto* lpSend = reinterpret_cast<SDHP_GOLDEN_ARCHER_GET_VALUES_SEND*>(lpMsg);
					SoloArcherRecord rec;
					LoadArcherRecord(GetArcherFilePath(lpSend->account), rec);

					size_t size = sizeof(SDHP_GOLDEN_ARCHER_GET_VALUES_RECV) + rec.registered.size() * sizeof(LUCKY_NUMBERS_REGISTERED);
					std::vector<BYTE> buf(size, 0);
					auto* pRecv = reinterpret_cast<SDHP_GOLDEN_ARCHER_GET_VALUES_RECV*>(buf.data());
					pRecv->header.set(0x04, 0x00, (WORD)size);
					pRecv->index = lpSend->index;
					std::memcpy(pRecv->account, lpSend->account, sizeof(pRecv->account));
					std::memcpy(pRecv->count, rec.data.count, sizeof(pRecv->count));
					std::memcpy(pRecv->LuckyNumber, rec.data.LuckyNumber, sizeof(pRecv->LuckyNumber));
					pRecv->registered = (int)rec.registered.size();
					auto* lpList = reinterpret_cast<LUCKY_NUMBERS_REGISTERED*>(buf.data() + sizeof(SDHP_GOLDEN_ARCHER_GET_VALUES_RECV));
					for (size_t i = 0; i < rec.registered.size(); ++i)
					{
						std::memcpy(lpList[i].LuckyNumber, rec.registered[i].c_str(), (std::min)(rec.registered[i].size(), (size_t)12));
					}
					gGoldenArcher.DGGoldenArcherGetValuesRecv(pRecv);
					break;
				}

				case 0x01: // Rena / Stone counts save (no answer)
				{
					auto* lpSave = reinterpret_cast<SDHP_GOLDEN_ARCHER_SAVE_COIN_SEND*>(lpMsg);
					std::string path = GetArcherFilePath(lpSave->account);
					SoloArcherRecord rec;
					LoadArcherRecord(path, rec);
					std::memcpy(rec.data.count, lpSave->count, sizeof(rec.data.count));
					if (SaveArcherRecord(path, rec) && g_SoloSaveEventCallback) g_SoloSaveEventCallback();
					break;
				}

				case 0x02: // Current (unregistered) lucky number save (no answer)
				{
					auto* lpSave = reinterpret_cast<SDHP_GOLDEN_ARCHER_SAVE_LUCKY_NUMBER_SEND*>(lpMsg);
					std::string path = GetArcherFilePath(lpSave->account);
					SoloArcherRecord rec;
					LoadArcherRecord(path, rec);
					std::memcpy(rec.data.LuckyNumber, lpSave->LuckyNumber, sizeof(rec.data.LuckyNumber));
					rec.data.LuckyNumber[12] = 0;
					if (SaveArcherRecord(path, rec) && g_SoloSaveEventCallback) g_SoloSaveEventCallback();
					break;
				}

				case 0x03: // Lucky number registration
				{
					auto* lpSend = reinterpret_cast<SDHP_GOLDEN_ARCHER_SAVE_LUCKY_NUMBER_SEND*>(lpMsg);
					std::string path = GetArcherFilePath(lpSend->account);
					char number[13];
					std::memcpy(number, lpSend->LuckyNumber, sizeof(number));
					number[12] = 0;

					SoloArcherRecord rec;
					LoadArcherRecord(path, rec);
					BYTE result = 1;
					if (number[0] != 0 && rec.registered.size() < SOLO_ARCHER_MAX_REGISTERED)
					{
						rec.registered.push_back(number);
						if (SaveArcherRecord(path, rec))
						{
							result = 0;
							if (g_SoloSaveEventCallback) g_SoloSaveEventCallback();
						}
					}

					SDHP_GOLDEN_ARCHER_SAVE_LUCKY_NUMBER_RECV pRecv;
					std::memset(&pRecv, 0, sizeof(pRecv));
					pRecv.header.set(0x04, 0x03, sizeof(pRecv));
					pRecv.index = lpSend->index;
					std::memcpy(pRecv.account, lpSend->account, sizeof(pRecv.account));
					std::memcpy(pRecv.LuckyNumber, number, sizeof(pRecv.LuckyNumber));
					pRecv.Result = result;
					gGoldenArcher.DGGoldenArcherRegisterLuckyRecv(&pRecv);
					break;
				}

				case 0x04: // Bingo: draw the winners among all registered numbers
				{
					auto* lpSend = reinterpret_cast<SDHP_BINGO_GET_WINNERS_SEND*>(lpMsg);
					std::vector<BINGO_WINNER> pool;
					for (const std::string& account : ListArcherAccounts())
					{
						SoloArcherRecord rec;
						LoadArcherRecord(GetArcherFilePath(account.c_str()), rec);
						for (const std::string& number : rec.registered)
						{
							BINGO_WINNER info;
							std::memset(&info, 0, sizeof(info));
							std::memcpy(info.Account, account.c_str(), (std::min)(account.size(), (size_t)10));
							std::memcpy(info.LuckyNumber, number.c_str(), (std::min)(number.size(), (size_t)12));
							pool.push_back(info);
						}
					}
					int wanted = (lpSend->count < 0) ? 0 : lpSend->count;
					std::vector<BINGO_WINNER> winners;
					while ((int)winners.size() < wanted && !pool.empty())
					{
						size_t pick = (size_t)(GetLargeRand() % (long)pool.size());
						winners.push_back(pool[pick]);
						pool.erase(pool.begin() + pick);
					}

					size_t size = sizeof(SDHP_BINGO_GET_WINNERS_RECV) + winners.size() * sizeof(BINGO_WINNER);
					std::vector<BYTE> buf(size, 0);
					auto* pRecv = reinterpret_cast<SDHP_BINGO_GET_WINNERS_RECV*>(buf.data());
					pRecv->header.set(0x04, 0x04, (WORD)size);
					pRecv->count = (int)winners.size();
					if (!winners.empty())
					{
						std::memcpy(buf.data() + sizeof(SDHP_BINGO_GET_WINNERS_RECV), winners.data(), winners.size() * sizeof(BINGO_WINNER));
					}
					LogAdd(LOG_BLUE, "[SoloDataServer] Bingo winners drawn: %d", pRecv->count);
					gGoldenArcherBingo.DGBingoGetWinnersRecv(pRecv);
					break;
				}

				case 0x05: // Bingo: forget every registered number
				{
					BYTE result = 0;
					for (const std::string& account : ListArcherAccounts())
					{
						std::string path = GetArcherFilePath(account.c_str());
						SoloArcherRecord rec;
						LoadArcherRecord(path, rec);
						if (rec.registered.empty())
						{
							continue;
						}
						rec.registered.clear();
						if (!SaveArcherRecord(path, rec))
						{
							result = 1;
						}
					}
					if (g_SoloSaveEventCallback) g_SoloSaveEventCallback();

					SDHP_BINGO_CLEAR_REGISTERED_RECV pRecv;
					pRecv.header.set(0x04, 0x05, sizeof(pRecv));
					pRecv.result = result;
					gGoldenArcherBingo.DGBingoClearRegisteredRecv(&pRecv);
					break;
				}
			}
			break;
		}

		case 0x05: // Global whisper and Command Manager (Reset / Grand Reset)
		{
			switch (subhead)
			{
				case 0x01: // Whisper to a character this GameServer does not have
				{          // (CGChatWhisperRecv, gObjFind failed).
					// There is only one GameServer, so the target is offline.
					// Result 0 makes the GameServer send C1:0C 00, and the
					// client writes "<target>: <GlobalText[482]>" in red in
					// the chat log. Upstream dropped the request: no answer.
					auto* lpSend = reinterpret_cast<SDHP_GLOBAL_WHISPER_SEND*>(lpMsg);

					SDHP_GLOBAL_WHISPER_RECV pRecv;
					std::memset(&pRecv, 0, sizeof(pRecv));
					pRecv.header.set(0x05, 0x01, sizeof(pRecv));
					pRecv.index = lpSend->index;
					std::memcpy(pRecv.account, lpSend->account, sizeof(pRecv.account));
					std::memcpy(pRecv.name, lpSend->name, sizeof(pRecv.name));
					pRecv.result = 0;
					std::memcpy(pRecv.TargetName, lpSend->TargetName, sizeof(pRecv.TargetName));
					std::memcpy(pRecv.message, lpSend->message, sizeof(pRecv.message));

					DGGlobalWhisperRecv(&pRecv);
					break;
				}

				case 0x04: // Reset Command Request
				{
					auto* lpSend = reinterpret_cast<SDHP_COMMAND_RESET_SEND*>(lpMsg);

					SDHP_COMMAND_RESET_RECV pRecv;
					pRecv.header.set(0x05, 0x04, sizeof(pRecv));
					pRecv.index = lpSend->index;
					std::memcpy(pRecv.account, lpSend->account, sizeof(pRecv.account));
					std::memcpy(pRecv.name, lpSend->name, sizeof(pRecv.name));
					pRecv.ResetDay = 0;
					pRecv.ResetWek = 0;
					pRecv.ResetMon = 0;

					LogAdd(LOG_BLUE, "[SoloDataServer] Processing /reset for [%s][%s]", lpSend->account, lpSend->name);
					gCommandManager.DGCommandResetRecv(&pRecv);
					break;
				}

				case 0x05: // Grand Reset Command Request
				{
					auto* lpSend = reinterpret_cast<SDHP_COMMAND_RESET_SEND*>(lpMsg);

					SDHP_COMMAND_RESET_RECV pRecv;
					pRecv.header.set(0x05, 0x05, sizeof(pRecv));
					pRecv.index = lpSend->index;
					std::memcpy(pRecv.account, lpSend->account, sizeof(pRecv.account));
					std::memcpy(pRecv.name, lpSend->name, sizeof(pRecv.name));
					pRecv.ResetDay = 0;
					pRecv.ResetWek = 0;
					pRecv.ResetMon = 0;

					LogAdd(LOG_BLUE, "[SoloDataServer] Processing /grandreset for [%s][%s]", lpSend->account, lpSend->name);
					gCommandManager.DGCommandGrandResetRecv(&pRecv);
					break;
				}
			}
			break;
		}

		case 0x07: // Guilds (Guild.cpp). There is one GameServer, so what a
		{          // DataServer sends to every server goes back to this one.
			switch (subhead)
			{
				case 0x00: // Create
				{
					auto* lpSend = reinterpret_cast<SDHP_GUILD_CREATE_SEND*>(lpMsg);
					char GuildName[9];
					char Master[11];
					CopyGuildText(GuildName, lpSend->GuildName, sizeof(lpSend->GuildName));
					CopyGuildText(Master, lpSend->Name, sizeof(lpSend->Name));

					SoloGuildList list;
					LoadGuildList(list);
					SDHP_GUILD_CREATE_RECV pRecv;
					std::memset(&pRecv, 0, sizeof(pRecv));
					pRecv.header.set(0x07, 0x00, sizeof(pRecv));
					pRecv.result = 0; // the client says the name is taken
					pRecv.flag = 1;
					pRecv.index = lpSend->index;
					std::memcpy(pRecv.GuildName, GuildName, sizeof(pRecv.GuildName));
					std::memcpy(pRecv.Name, Master, sizeof(pRecv.Name));
					std::memcpy(pRecv.Mark, lpSend->Mark, sizeof(pRecv.Mark));

					if (GuildName[0] == 0 || Master[0] == 0 || FindGuild(list, GuildName) != nullptr)
					{
						LogAdd(LOG_RED, "[SoloDataServer] Guild create refused: %s exists or is empty", GuildName);
					}
					else if (FindMemberGuild(list, Master, nullptr) != nullptr)
					{
						LogAdd(LOG_RED, "[SoloDataServer] Guild create refused: %s is already in a guild", Master);
					}
					else if (list.guilds.size() < SOLO_GUILD_MAX_COUNT && list.NextNumber <= 0xFFFF)
					{
						// The number is also the viewport guild key, a WORD on the wire.
						SOLO_GUILD_DATA guild;
						std::memset(&guild, 0, sizeof(guild));
						guild.Number = list.NextNumber++;
						std::memcpy(guild.Name, GuildName, sizeof(guild.Name));
						std::memcpy(guild.Mark, lpSend->Mark, sizeof(guild.Mark));
						guild.count = 1;
						std::memcpy(guild.Members[0].Name, Master, sizeof(guild.Members[0].Name));
						guild.Members[0].status = GUILD_STATUS_MASTER;
						list.guilds.push_back(guild);
						if (SaveGuildList(list))
						{
							pRecv.result = 1;
							pRecv.GuildNumber = guild.Number;
							LogAdd(LOG_GREEN, "[SoloDataServer] Guild %s (%d) created by %s", GuildName, guild.Number, Master);
							if (g_SoloSaveEventCallback) g_SoloSaveEventCallback();
						}
					}

					gGuild.DGGuildCreateRecv(&pRecv);
					if (pRecv.result == 1)
					{
						// The created guild holds the master only by name: the
						// member info adds him as its first member in game.
						SOLO_GUILD_DATA* guild = FindGuild(list, GuildName);
						if (guild != nullptr)
						{
							SendGuildMemberInfo(*guild, 0);
						}
					}
					break;
				}

				case 0x01: // Delete (only the master disbands)
				{
					auto* lpSend = reinterpret_cast<SDHP_GUILD_DELETE_SEND*>(lpMsg);
					char GuildName[9];
					char Name[11];
					CopyGuildText(GuildName, lpSend->GuildName, sizeof(lpSend->GuildName));
					CopyGuildText(Name, lpSend->Name, sizeof(lpSend->Name));

					SoloGuildList list;
					LoadGuildList(list);
					SDHP_GUILD_DELETE_RECV pRecv;
					std::memset(&pRecv, 0, sizeof(pRecv));
					pRecv.header.set(0x07, 0x01, sizeof(pRecv));
					pRecv.result = 0;
					pRecv.flag = 1;
					pRecv.index = lpSend->index;
					std::memcpy(pRecv.GuildName, GuildName, sizeof(pRecv.GuildName));
					std::memcpy(pRecv.Name, Name, sizeof(pRecv.Name));

					SOLO_GUILD_DATA* guild = FindGuild(list, GuildName);
					if (guild != nullptr && _stricmp(guild->Members[0].Name, Name) == 0)
					{
						std::memcpy(pRecv.GuildName, guild->Name, sizeof(pRecv.GuildName));
						RemoveGuild(list, guild);
						if (SaveGuildList(list))
						{
							pRecv.result = 1;
							LogAdd(LOG_BLUE, "[SoloDataServer] Guild %s disbanded by %s", GuildName, Name);
							if (g_SoloSaveEventCallback) g_SoloSaveEventCallback();
						}
					}

					gGuild.DGGuildDeleteRecv(&pRecv);
					break;
				}

				case 0x02: // Member left the game (no storage change)
				{
					auto* lpSend = reinterpret_cast<SDHP_GUILD_MEMBER_DISCONNECT_SEND*>(lpMsg);
					SDHP_GUILD_MEMBER_DISCONNECT_RECV pRecv;
					std::memset(&pRecv, 0, sizeof(pRecv));
					pRecv.header.set(0x07, 0x02, sizeof(pRecv));
					CopyGuildText(pRecv.GuildName, lpSend->GuildName, sizeof(lpSend->GuildName));
					CopyGuildText(pRecv.Name, lpSend->Name, sizeof(lpSend->Name));
					gGuild.DGGuildMemberDisconnectRecv(&pRecv);
					break;
				}

				case 0x03: // Member join (the master accepted)
				{
					auto* lpSend = reinterpret_cast<SDHP_GUILD_MEMBER_JOIN_SEND*>(lpMsg);
					char GuildName[9];
					char Name[11];
					CopyGuildText(GuildName, lpSend->GuildName, sizeof(lpSend->GuildName));
					CopyGuildText(Name, lpSend->Name, sizeof(lpSend->Name));

					SoloGuildList list;
					LoadGuildList(list);
					SDHP_GUILD_MEMBER_JOIN_RECV pRecv;
					std::memset(&pRecv, 0, sizeof(pRecv));
					pRecv.header.set(0x07, 0x03, sizeof(pRecv));
					pRecv.result = 0;
					pRecv.flag = 1;
					pRecv.index = lpSend->index;
					std::memcpy(pRecv.GuildName, GuildName, sizeof(pRecv.GuildName));
					std::memcpy(pRecv.Name, Name, sizeof(pRecv.Name));
					pRecv.server = (WORD)gServerInfo.m_ServerCode;

					SOLO_GUILD_DATA* guild = FindGuild(list, GuildName);
					if (guild == nullptr || Name[0] == 0)
					{
						pRecv.result = 0;
					}
					else if (FindMemberGuild(list, Name, nullptr) != nullptr)
					{
						pRecv.result = 5; // already in a guild
					}
					else if (guild->count >= MAX_GUILD_MEMBER)
					{
						pRecv.result = 2; // guild full
					}
					else
					{
						std::memcpy(pRecv.GuildName, guild->Name, sizeof(pRecv.GuildName));
						std::memcpy(guild->Members[guild->count].Name, Name, sizeof(guild->Members[guild->count].Name));
						guild->Members[guild->count].status = GUILD_STATUS_MEMBER;
						guild->count++;
						if (SaveGuildList(list))
						{
							pRecv.result = 1;
							LogAdd(LOG_BLUE, "[SoloDataServer] %s joined guild %s", Name, GuildName);
							if (g_SoloSaveEventCallback) g_SoloSaveEventCallback();
						}
					}

					gGuild.DGGuildMemberJoinRecv(&pRecv);
					break;
				}

				case 0x04: // Member leaves or is sent off (not the master)
				{
					auto* lpSend = reinterpret_cast<SDHP_GUILD_MEMBER_DELETE_SEND*>(lpMsg);
					char GuildName[9];
					char Name[11];
					CopyGuildText(GuildName, lpSend->GuildName, sizeof(lpSend->GuildName));
					CopyGuildText(Name, lpSend->Name, sizeof(lpSend->Name));

					SoloGuildList list;
					LoadGuildList(list);
					SDHP_GUILD_MEMBER_DELETE_RECV pRecv;
					std::memset(&pRecv, 0, sizeof(pRecv));
					pRecv.header.set(0x07, 0x04, sizeof(pRecv));
					pRecv.result = 0;
					pRecv.flag = 1;
					pRecv.index = lpSend->index;
					std::memcpy(pRecv.GuildName, GuildName, sizeof(pRecv.GuildName));
					std::memcpy(pRecv.Name, Name, sizeof(pRecv.Name));

					int slot = -1;
					SOLO_GUILD_DATA* guild = FindMemberGuild(list, Name, &slot);
					if (guild != nullptr && slot > 0 && _stricmp(guild->Name, GuildName) == 0)
					{
						std::memcpy(pRecv.GuildName, guild->Name, sizeof(pRecv.GuildName));
						std::memcpy(pRecv.Name, guild->Members[slot].Name, sizeof(pRecv.Name));
						RemoveGuildMember(*guild, slot);
						if (SaveGuildList(list))
						{
							pRecv.result = 1;
							LogAdd(LOG_BLUE, "[SoloDataServer] %s left guild %s", Name, GuildName);
							if (g_SoloSaveEventCallback) g_SoloSaveEventCallback();
						}
					}

					gGuild.DGGuildMemberDeleteRecv(&pRecv);
					break;
				}

				case 0x05: // Member info, on every character load
				{
					auto* lpSend = reinterpret_cast<SDHP_GUILD_MEMBER_GET_INFO_SEND*>(lpMsg);
					char Name[11];
					CopyGuildText(Name, lpSend->Name, sizeof(lpSend->Name));

					SoloGuildList list;
					LoadGuildList(list);
					int slot = -1;
					SOLO_GUILD_DATA* guild = FindMemberGuild(list, Name, &slot);
					if (guild != nullptr) // not in a guild: a DataServer says nothing
					{
						SendGuildMemberInfo(*guild, slot);
					}
					break;
				}

				case 0x06: // Score update (guild war / battle soccer)
				{
					auto* lpSend = reinterpret_cast<SDHP_GUILD_SCORE_UPDATE_SEND*>(lpMsg);
					SDHP_GUILD_SCORE_UPDATE_RECV pRecv;
					std::memset(&pRecv, 0, sizeof(pRecv));
					pRecv.header.set(0x07, 0x06, sizeof(pRecv));
					CopyGuildText(pRecv.GuildName, lpSend->GuildName, sizeof(lpSend->GuildName));
					pRecv.score = lpSend->score;

					SoloGuildList list;
					LoadGuildList(list);
					SOLO_GUILD_DATA* guild = FindGuild(list, pRecv.GuildName);
					if (guild != nullptr)
					{
						guild->Score = lpSend->score;
						if (SaveGuildList(list) && g_SoloSaveEventCallback) g_SoloSaveEventCallback();
					}

					gGuild.DGGuildScoreUpdateRecv(&pRecv);
					break;
				}

				case 0x07: // Guild chat (@message)
				{
					auto* lpSend = reinterpret_cast<SDHP_GUILD_GLOBAL_CHAT_SEND*>(lpMsg);
					SDHP_GUILD_GLOBAL_CHAT_RECV pRecv;
					std::memset(&pRecv, 0, sizeof(pRecv));
					pRecv.header.set(0x07, 0x07, sizeof(pRecv));
					CopyGuildText(pRecv.GuildName, lpSend->GuildName, sizeof(lpSend->GuildName));
					std::memcpy(pRecv.Name, lpSend->Name, sizeof(pRecv.Name));
					std::memcpy(pRecv.message, lpSend->message, sizeof(pRecv.message));
					gGuild.DGGuildGlobalChatRecv(&pRecv);
					break;
				}

				case 0x08: // Guild notice (@>message, master only), shown on every load
				{
					auto* lpSend = reinterpret_cast<SDHP_GUILD_GLOBAL_NOTICE_SEND*>(lpMsg);
					SDHP_GUILD_GLOBAL_NOTICE_RECV pRecv;
					std::memset(&pRecv, 0, sizeof(pRecv));
					pRecv.header.set(0x07, 0x08, sizeof(pRecv));
					CopyGuildText(pRecv.GuildName, lpSend->GuildName, sizeof(lpSend->GuildName));
					CopyGuildText(pRecv.message, lpSend->message, sizeof(lpSend->message));

					SoloGuildList list;
					LoadGuildList(list);
					SOLO_GUILD_DATA* guild = FindGuild(list, pRecv.GuildName);
					if (guild != nullptr)
					{
						std::memcpy(guild->Notice, pRecv.message, sizeof(guild->Notice));
						if (SaveGuildList(list) && g_SoloSaveEventCallback) g_SoloSaveEventCallback();
					}

					gGuild.DGGuildGlobalNoticeRecv(&pRecv);
					break;
				}
			}
			break;
		}
	}
}
