#include "stdafx.h"
#include "Log.h"
#include <cstdio>
#include <cstring>
#include <filesystem>

CLog gLog;

#if SOLO_MULTIPLAYER
// Bytes in each category's current daily file. A hostile client can make the
// server log a line per packet (LOG_CHAT logs every chat frame), so each daily
// file stops growing at kLogFileCap; the gateway deletes files older than
// MU_LOG_DAYS. Lines past the cap still reach stdout.
// shortcut: fixed cap, dropped lines are not counted; make it configurable if an operator needs complete logs.
static const unsigned long long kLogFileCap = 8ull * 1024 * 1024;
static unsigned long long s_LogBytes[MAX_LOG] = { 0 };

static void SoloLogOpened(int type, const char* filename)
{
	std::error_code ec;
	unsigned long long size = std::filesystem::file_size(filename, ec);
	s_LogBytes[type] = ec ? 0 : size;
}
#endif

CLog::CLog()
{
	this->m_count = 0;
}

CLog::~CLog()
{
	for (int n = 0; n < this->m_count; n++)
	{
		if (this->m_LogInfo[n].Active != 0 && this->m_LogInfo[n].File != nullptr)
		{
			std::fclose(this->m_LogInfo[n].File);
			this->m_LogInfo[n].File = nullptr;
		}
	}
}

void CLog::AddLog(int active, const char* directory)
{
	if (this->m_count < 0 || this->m_count >= MAX_LOG)
	{
		return;
	}

	LOG_INFO* lpInfo = &this->m_LogInfo[this->m_count++];

	lpInfo->Active = active;
	lpInfo->File = nullptr;

#if SOLO_MULTIPLAYER
	// Node host: log files go under /logs, which the host mounts on a real disk
	// directory. Without that mount they would grow forever in MEMFS, so file
	// logging is turned off instead (stdout output is kept).
	std::error_code logEc;
	if (lpInfo->Active != 0 && !std::filesystem::is_directory("/logs", logEc))
	{
		lpInfo->Active = 0;
	}
	std::snprintf(lpInfo->Directory, sizeof(lpInfo->Directory), "logs/%s", directory);
#else
	strcpy_s(lpInfo->Directory, directory);
#endif

	if (lpInfo->Active != 0)
	{
#if SOLO_MULTIPLAYER
		std::filesystem::create_directories(lpInfo->Directory, logEc);
#else
		std::filesystem::create_directories(lpInfo->Directory);
#endif

		SYSTEMTIME time;

		GetLocalTime(&time);

		lpInfo->Day = time.wDay;

		lpInfo->Month = time.wMonth;

		lpInfo->Year = time.wYear;

		std::snprintf(lpInfo->Filename, sizeof(lpInfo->Filename), "./%s/%04d-%02d-%02d.txt", lpInfo->Directory, lpInfo->Year, lpInfo->Month, lpInfo->Day);

		lpInfo->File = std::fopen(lpInfo->Filename, "a");

		if (lpInfo->File == nullptr)
		{
			lpInfo->Active = 0;

			return;
		}

#if SOLO_MULTIPLAYER
		SoloLogOpened(this->m_count - 1, lpInfo->Filename);
#endif
	}
}

void CLog::Output(eLogType type, const char* text, ...)
{
	if (type < 0 || type >= this->m_count)
	{
		return;
	}

	LOG_INFO* lpInfo = &this->m_LogInfo[type];

	if (lpInfo->Active == 0)
	{
		return;
	}

	SYSTEMTIME time;

	GetLocalTime(&time);

	if (time.wDay != lpInfo->Day || time.wMonth != lpInfo->Month || time.wYear != lpInfo->Year)
	{
		if (lpInfo->File != nullptr)
		{
			std::fclose(lpInfo->File);
			lpInfo->File = nullptr;
		}

		lpInfo->Day = time.wDay;

		lpInfo->Month = time.wMonth;

		lpInfo->Year = time.wYear;

		std::snprintf(lpInfo->Filename, sizeof(lpInfo->Filename), "./%s/%04d-%02d-%02d.txt", lpInfo->Directory, lpInfo->Year, lpInfo->Month, lpInfo->Day);

		lpInfo->File = std::fopen(lpInfo->Filename, "a");

		if (lpInfo->File == nullptr)
		{
			lpInfo->Active = 0;

			return;
		}

#if SOLO_MULTIPLAYER
		SoloLogOpened(type, lpInfo->Filename);
#endif
	}

	char temp[1024] = { 0 };

	va_list arg;

	va_start(arg, text);

	vsprintf_s(temp, text, arg);

	va_end(arg);

	char buff[1024] = { 0 };

	std::snprintf(buff, sizeof(buff), "%02d:%02d:%02d %s\r\n", time.wHour, time.wMinute, time.wSecond, temp);

#if SOLO_MULTIPLAYER
	if (lpInfo->File != nullptr)
	{
		unsigned long long len = std::strlen(buff);
		if (s_LogBytes[type] + len <= kLogFileCap)
		{
			std::fputs(buff, lpInfo->File);
			std::fflush(lpInfo->File);
			s_LogBytes[type] += len;
		}
		else if (s_LogBytes[type] <= kLogFileCap)
		{
			std::fputs("-- daily log size cap reached: further lines are dropped until tomorrow --\r\n", lpInfo->File);
			std::fflush(lpInfo->File);
			s_LogBytes[type] = kLogFileCap + 1;
		}
	}
#else
	if (lpInfo->File != nullptr)
	{
		std::fputs(buff, lpInfo->File);
		std::fflush(lpInfo->File);
	}
#endif

	std::fputs(buff, stdout);
	std::fflush(stdout);
}

