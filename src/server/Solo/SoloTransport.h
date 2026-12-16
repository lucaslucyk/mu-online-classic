#pragma once

#include "stdafx.h"
#include <cstdint>
#include <functional>

// Callback type for sending packets to WebAssembly host (JavaScript / Web Worker)
using SoloPacketCallback = void (*)(const uint8_t* data, int size);
using SoloPacketCallbackEx = void (*)(int aIndex, const uint8_t* data, int size);
using SoloDisconnectCallback = void (*)(int aIndex);

void SoloTransport_SetSendCallback(SoloPacketCallback callback);
void SoloTransport_SetSendCallbackEx(SoloPacketCallbackEx callback);
void SoloTransport_SetDisconnectCallback(SoloDisconnectCallback callback);
void SoloTransport_SendToClient(int aIndex, const uint8_t* data, int size);
int  SoloTransport_GetPlayerIndex();
void SoloTransport_SetPlayerIndex(int index);

#if SOLO_MULTIPLAYER
// Account bound to a session by the host (multiplayer build only).
bool        SoloSession_SetAccount(int aIndex, const char* account);
const char* SoloSession_GetAccount(int aIndex); // nullptr when unbound
void        SoloSession_Clear(int aIndex);
#endif
