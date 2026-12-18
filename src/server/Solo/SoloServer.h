#pragma once

#include <cstdint>

#ifdef __cplusplus
extern "C" {
#endif

#if defined(__EMSCRIPTEN__)
#define SOLO_API __attribute__((used))
#else
#define SOLO_API
#endif

// Initialize Solo GameServer with paths to game data and player save directories
SOLO_API int  SoloServer_Init(const char* dataDir, const char* saveDir);

// Advance server game loop by elapsedMs
SOLO_API void SoloServer_Tick(int elapsedMs);

// Connect a local player session and return player index
SOLO_API int  SoloServer_ConnectPlayer(const char* ipAddress);

// Disconnect player session
SOLO_API void SoloServer_DisconnectPlayer(int aIndex);

// Feed incoming packet from Client to GameServer (solo: credited to the last connected player)
SOLO_API void SoloServer_ReceiveClientPacket(const uint8_t* data, int size);

// Feed exactly one complete client frame (C1/C2/C3/C4) for player aIndex.
// Returns 1 if the frame was dispatched, 0 if it was rejected (bad index, not
// connected, malformed or oversized frame, size != declared frame length).
SOLO_API int  SoloServer_ReceiveClientPacketFor(int aIndex, const uint8_t* data, int size);

// Register callback for packets emitted by GameServer towards Client (no player index)
SOLO_API void SoloServer_SetSendCallback(void (*callback)(const uint8_t* data, int size));

// Register callback for packets emitted by GameServer, with the target player index
SOLO_API void SoloServer_SetSendCallbackEx(void (*callback)(int aIndex, const uint8_t* data, int size));

// Register callback fired after a player session is removed, for every
// disconnect (server-initiated or requested through SoloServer_DisconnectPlayer)
SOLO_API void SoloServer_SetDisconnectCallback(void (*callback)(int aIndex));

// Register callback triggered whenever player data or warehouse is saved
SOLO_API void SoloServer_SetSaveCallback(void (*callback)());

// Query basic server stats
SOLO_API int  SoloServer_GetPlayerCount();
SOLO_API int  SoloServer_GetMonsterCount();

// Immediately flush in-memory state (inventory, character stats, warehouse) for all active players to disk
SOLO_API int  SoloServer_SaveAll();

// Difficulty management (0: Easy, 1: Medium, 2: Hard)
SOLO_API void SoloServer_SetDifficulty(int mode);
SOLO_API int  SoloServer_GetDifficulty();

// Experience rate (normal and event) that replaces the difficulty preset's;
// 0 keeps the preset's. Multiplayer: only before Init, like the difficulty.
SOLO_API void SoloServer_SetExpRate(int rate);
SOLO_API int  SoloServer_GetExpRate();

#if SOLO_MULTIPLAYER
// Bind the authenticated account of a connected, not yet logged in session.
// The login packet's account is ignored; this account is used instead.
// Returns 1 on success, 0 if the index is not in that state or the name is invalid.
SOLO_API int  SoloServer_SetSessionAccount(int aIndex, const char* account);
#endif

#ifdef __cplusplus
}
#endif
