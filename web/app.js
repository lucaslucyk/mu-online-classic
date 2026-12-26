/**
 * ============================================================================
 * MU Online Solo Classic - Web Application Controller & Client Bridge
 * ============================================================================
 */

const BUILD_VERSION = window.BUILD_VERSION = 'login133';

// ── 1. Virtual Touch Controls & On-Screen Keyboard ──────────────────────────

window.muInstallKeys = function () {
  var btn = document.getElementById('muKeyBtn');
  var pad = document.getElementById('muKeys');
  if (!btn || !pad || btn._mu) return;
  btn._mu = 1;
  var held = {};

  function send(down, vk, ch) {
    // Enter goes through section 9, so a frame without a logic step can't drop it.
    if (vk === 13 && window.muEnterKey) { window.muEnterKey(!!down); return; }
    if (typeof Module !== 'undefined' && Module._mu_key)
      Module._mu_key(down ? 1 : 0, vk | 0, down ? (ch | 0) : 0);
  }

  function stop(ev) {
    ev.preventDefault();
    ev.stopPropagation();
  }

  btn.addEventListener('pointerdown', function (ev) {
    stop(ev);
    var open = pad.classList.toggle('on');
    btn.classList.toggle('on', open);
  });

  pad.addEventListener('pointerdown', function (ev) {
    var key = ev.target.closest('button');
    if (!key) return;
    stop(ev);
    if (key.getAttribute('data-lock')) {
      var vk = key.getAttribute('data-lock') | 0;
      var on = !key.classList.contains('lit');
      key.classList.toggle('lit', on);
      send(on, vk, 0);
      return;
    }
    var vk = key.getAttribute('data-vk') | 0;
    var ch = key.getAttribute('data-ch');
    ch = ch == null ? 0 : (ch | 0);
    if (ch >= 97 && ch <= 122 && pad.querySelector('[data-lock="16"].lit')) ch -= 32;
    send(1, vk, ch);
    var rep = 0;
    if (ch) {
      rep = setTimeout(function tick() {
        var h = held[ev.pointerId];
        if (!h) return;
        send(1, vk, ch);
        h.timer = setTimeout(tick, 45);
      }, 420);
    }
    held[ev.pointerId] = { vk: vk, timer: rep };
    key.setPointerCapture(ev.pointerId);
  });

  function release(ev) {
    var h = held[ev.pointerId];
    if (!h) return;
    clearTimeout(h.timer);
    send(0, h.vk, 0);
    delete held[ev.pointerId];
  }

  pad.addEventListener('pointerup', release);
  pad.addEventListener('pointercancel', release);

  window.addEventListener('blur', function () {
    Object.keys(held).forEach(function (id) {
      clearTimeout(held[id].timer);
      send(0, held[id].vk, 0);
    });
    held = {};
  });
};

window.muInstallTouch = function () {
  var stick = document.getElementById('muStick');
  var knob = document.getElementById('muStickKnob');
  var rbtn = document.getElementById('muRBtn');
  if (!stick || stick._mu) return;
  stick._mu = 1;
  var radius = 40;
  var lastX = 0, lastY = 0, timer = 0, pid = -1;

  function stickSend() {
    if (typeof Module !== 'undefined' && Module._mu_stick)
      Module._mu_stick(lastX | 0, lastY | 0);
  }

  function place(ev) {
    var box = stick.getBoundingClientRect();
    var dx = ev.clientX - (box.left + box.width / 2);
    var dy = ev.clientY - (box.top + box.height / 2);
    var len = Math.sqrt(dx * dx + dy * dy);
    var kx = 0, ky = 0;
    lastX = 0;
    lastY = 0;
    if (len > 8) {
      var clamped = Math.min(len, radius);
      var s = clamped / len;
      kx = dx * s;
      ky = dy * s;
      lastX = Math.round((dx / len) * (clamped / radius) * 100);
      lastY = Math.round((dy / len) * (clamped / radius) * 100);
    }
    knob.style.transform = 'translate(' + kx + 'px,' + ky + 'px)';
    stickSend();
  }

  function arm() {
    if (timer) return;
    timer = setInterval(stickSend, 40);
  }

  function disarm() {
    lastX = 0;
    lastY = 0;
    knob.style.transform = '';
    stickSend();
    if (timer) { clearInterval(timer); timer = 0; }
    pid = -1;
  }

  stick.addEventListener('pointerdown', function (ev) {
    ev.preventDefault();
    ev.stopPropagation();
    pid = ev.pointerId;
    place(ev);
    arm();
    try { stick.setPointerCapture(ev.pointerId); } catch (e) { }
  });

  stick.addEventListener('pointermove', function (ev) {
    if (ev.pointerId !== pid) return;
    ev.preventDefault();
    place(ev);
  });

  stick.addEventListener('pointerup', function (ev) {
    if (ev.pointerId !== pid) return;
    ev.preventDefault();
    disarm();
  });

  stick.addEventListener('pointercancel', disarm);

  if (rbtn && !rbtn._mu) {
    rbtn._mu = 1;
    var rpid = -1;

    function rsend(down) {
      if (typeof Module !== 'undefined' && Module._mu_rbutton)
        Module._mu_rbutton(down ? 1 : 0);
    }

    rbtn.addEventListener('pointerdown', function (ev) {
      ev.preventDefault();
      ev.stopPropagation();
      rpid = ev.pointerId;
      rbtn.classList.add('on');
      rsend(1);
      try { rbtn.setPointerCapture(ev.pointerId); } catch (e) { }
    });

    function rlift(ev) {
      if (ev && ev.pointerId !== rpid) return;
      rbtn.classList.remove('on');
      rsend(0);
      rpid = -1;
    }

    rbtn.addEventListener('pointerup', rlift);
    rbtn.addEventListener('pointercancel', rlift);
  }

  window.addEventListener('blur', function () {
    disarm();
    if (rbtn) {
      rbtn.classList.remove('on');
      if (typeof Module !== 'undefined' && Module._mu_rbutton) Module._mu_rbutton(0);
    }
  });
};

// ── 2. Gamepad / Steam Deck Controller Support ─────────────────────────────
// PC gamepads and the Steam Deck controls share the standard mapping:
// left stick walks, right stick moves the cursor, RT/RB holds the right
// button, A holds the left button, B and Back are Esc, Start is Enter.

window.muInstallPad = function () {
  if (window._muPad) return;
  window._muPad = 1;
  var cursor = { x: 320, y: 240 };
  var latched = {};
  var stickOn = 0, rDown = 0, lDown = 0, seen = 0;

  function call(name, args) {
    var fn = (typeof Module !== 'undefined') ? Module[name] : null;
    if (fn) fn.apply(null, args);
  }

  function setKey(name, down, vk, ch) {
    var viaEnter = function (vk1) { return vk1 === 13 && window.muEnterKey; }; // see section 9
    if (down && !latched[name]) {
      latched[name] = vk;
      if (viaEnter(vk)) window.muEnterKey(true); else call('_mu_key', [1, vk, ch || 0]);
    }
    if (!down && latched[name]) {
      var vk0 = latched[name];
      latched[name] = 0;
      if (viaEnter(vk0)) window.muEnterKey(false); else call('_mu_key', [0, vk0, 0]);
    }
  }

  function releaseAll() {
    if (stickOn) { stickOn = 0; call('_mu_stick', [0, 0]); }
    if (rDown) { rDown = 0; call('_mu_rbutton', [0]); }
    if (lDown) { lDown = 0; call('_mu_lbutton', [0]); }
    Object.keys(latched).forEach(function (name) { setKey(name, 0, 0, 0); });
  }

  function pressed(pad, i) {
    var b = pad.buttons && pad.buttons[i];
    return !!(b && (b.pressed || b.value > 0.45));
  }

  function axis(pad, i) {
    var v = (pad.axes && pad.axes[i]) || 0;
    return Math.abs(v) < 0.18 ? 0 : v;
  }

  window.muReadPad = function (pad) {
    if (!pad || !pad.connected) { if (seen) releaseAll(); seen = 0; return; }
    seen = 1;
    var lx = axis(pad, 0), ly = axis(pad, 1);
    if (lx || ly) { stickOn = 1; call('_mu_stick', [Math.round(lx * 100), Math.round(ly * 100)]); }
    else if (stickOn) { stickOn = 0; call('_mu_stick', [0, 0]); }
    var rx = axis(pad, 2), ry = axis(pad, 3);
    if (!stickOn && (rx || ry)) {
      cursor.x = Math.max(0, Math.min(639, cursor.x + rx * 14));
      cursor.y = Math.max(0, Math.min(479, cursor.y + ry * 14));
      call('_mu_cursor', [cursor.x | 0, cursor.y | 0]);
    }
    var attack = pressed(pad, 7) || pressed(pad, 5);
    if (attack !== !!rDown) { rDown = attack ? 1 : 0; call('_mu_rbutton', [rDown]); }
    var south = pressed(pad, 0);
    if (!stickOn && south !== !!lDown) { lDown = south ? 1 : 0; call('_mu_lbutton', [lDown]); }
    if (stickOn && lDown) { lDown = 0; call('_mu_lbutton', [0]); }
    setKey('up', pressed(pad, 12), 38, 0);
    setKey('down', pressed(pad, 13), 40, 0);
    setKey('left', pressed(pad, 14), 37, 0);
    setKey('right', pressed(pad, 15), 39, 0);
    setKey('b', pressed(pad, 1), 27, 0);
    setKey('back', pressed(pad, 8), 27, 0);
    setKey('start', pressed(pad, 9), 13, 13);
  };

  function tick() {
    var pad = null;
    var list = navigator.getGamepads ? navigator.getGamepads() : [];
    for (var i = 0; i < list.length; i++) {
      if (list[i] && list[i].connected) { pad = list[i]; break; }
    }
    window.muReadPad(pad);
    requestAnimationFrame(tick);
  }
  requestAnimationFrame(tick);
};

// ── 3. WebAudio Management ──────────────────────────────────────────────────

window.muInstallAudio = function () {
  if (window._muAudio) return;
  window._muAudio = 1;
  var canvas = document.getElementById('canvas');

  function sync() {
    // The canvas covers the page, and game clicks swallow the default
    // focus, so the canvas is rarely the active element. Mute only when
    // the tab itself is in the background.
    var on = document.visibilityState === 'visible' && document.hasFocus();
    if (typeof Module !== 'undefined' && Module._mu_audible)
      Module._mu_audible(on ? 1 : 0);
    if (document.visibilityState === 'hidden' && window.soloBridge && window.soloBridge.saveNow) {
      window.soloBridge.saveNow();
    }
  }

  function resume() {
    if (canvas) canvas.focus({ preventScroll: true });
    sync();
    var list = window.miniaudio && window.miniaudio.devices;
    if (!list) return;
    for (var i = 0; i < list.length; i++) {
      var device = list[i];
      if (device && device.webaudio && device.webaudio.resume)
        device.webaudio.resume();
    }
  }

  document.addEventListener('mousedown', function (ev) {
    var t = ev.target && ev.target.closest && ev.target.closest('#muKeys, #muStick, #muKeyBtn, #muRBtn');
    if (!t) return;
    ev.preventDefault();
    if (canvas) canvas.focus({ preventScroll: true });
  }, true);

  document.addEventListener('pointerdown', resume, true);
  window.addEventListener('blur', sync);
  window.addEventListener('focus', sync);
  document.addEventListener('visibilitychange', sync);
  sync();
};

// ── 4. Zero-Network In-Memory Bridge to GameServer Web Worker ───────────────

(function () {
  // Multiplayer gateway mode uses the WebSocket bridge (section 4w) instead.
  if (window.MU_GATEWAY) return;
  var worker = null;
  var workerReady = false;
  var currentRealm = 0;
  var pendingConnectRealm = null;
  var incomingQueue = [];
  var quitSaveWaiters = [];
  var isDesktopApp = !!(typeof window !== 'undefined' && window.muDesktop && window.muDesktop.isDesktop);

  function getSaveKey(realm) {
    return 'mu_solo_realm_' + (realm !== undefined ? realm : currentRealm) + '_vault';
  }

  function loadSavedContainer(realm) {
    try {
      const raw = localStorage.getItem(getSaveKey(realm));
      if (raw) {
        const parsed = JSON.parse(raw);
        if (parsed && typeof parsed === 'object') return parsed;
      }
    } catch (e) {
      console.error('[SoloBridge] Failed to load save container:', e);
    }
    return null;
  }

  async function loadSavedContainerAsync(realm) {
    if (isDesktopApp && window.muDesktop.loadRealmSave) {
      try {
        const diskSave = await window.muDesktop.loadRealmSave(realm);
        if (diskSave && typeof diskSave === 'object') {
          return diskSave;
        }
      } catch (e) {
        console.error('[SoloBridge] Failed to load desktop save:', e);
      }
      // Migrate legacy localStorage save if present
      const legacy = loadSavedContainer(realm);
      if (legacy && window.muDesktop.saveRealmSave) {
        try {
          await window.muDesktop.saveRealmSave(realm, legacy);
        } catch (_migErr) {}
      }
      return legacy;
    }
    return loadSavedContainer(realm);
  }

  async function persistSaveContainer(realm, container) {
    if (!container || typeof container !== 'object') return;
    if (isDesktopApp && window.muDesktop.saveRealmSave) {
      const res = await window.muDesktop.saveRealmSave(realm, container);
      if (!res || !res.ok) {
        throw new Error((res && res.error) || 'Desktop disk write failed');
      }
      return;
    }
    localStorage.setItem(getSaveKey(realm), JSON.stringify(container));
  }

  function deliverPacketToClient(bytes) {
    var heap = null;
    try {
      heap = (typeof window !== 'undefined' && window.HEAPU8) || (typeof Module !== 'undefined' && Module.HEAPU8);
    } catch (e) { }
    if (typeof Module !== 'undefined' && Module._mu_net_push_packet && Module._mu_net_get_push_buffer && heap) {
      const ptr = Module._mu_net_get_push_buffer();
      heap.set(bytes, ptr);
      Module._mu_net_push_packet(bytes.length);
    } else {
      incomingQueue.push(bytes);
    }
  }

  function initServerWorker(difficulty) {
    if (difficulty === undefined) difficulty = 0;
    if (worker) return;
    currentRealm = difficulty;
    console.log('[SoloBridge] Initializing Server Web Worker for difficulty realm:', difficulty);
    const tracePackets = new URLSearchParams(window.location.search).get('debugPackets') === '1';
    worker = new Worker(`server_worker.js?v=${BUILD_VERSION}${tracePackets ? '&debugPackets=1' : ''}`);

    worker.onmessage = function (e) {
      const msg = e.data;
      if (!msg) return;

      if (msg.type === 'LOG') {
        console.log(`%c[SoloServer] ${msg.message}`, `color: ${msg.color || '#60a5fa'}`);
      } else if (msg.type === 'SERVER_READY') {
        console.log('[SoloBridge] Solo GameServer is READY! Monsters:', msg.monsters, 'Realm:', msg.difficulty);
        workerReady = true;
        if (window.muUpdateRealmBadge) {
          window.muUpdateRealmBadge(msg.difficulty !== undefined ? msg.difficulty : currentRealm);
        }
        if (pendingConnectRealm !== null) {
          const r = pendingConnectRealm;
          pendingConnectRealm = null;
          window.soloBridge.connect(r);
        }
      } else if (msg.type === 'PACKET_FROM_SERVER') {
        deliverPacketToClient(msg.data instanceof Uint8Array ? msg.data : new Uint8Array(msg.data));
      } else if (msg.type === 'AUTO_SAVE_DATA') {
        if (msg.saves) {
          persistSaveContainer(currentRealm, msg.saves).then(function () {
            console.log(`[SoloBridge] Auto-saved vault for realm ${currentRealm}`);
            if (msg.manual && window.muShowToast) {
              window.muShowToast("Game saved successfully!");
            }
          }).catch(function (err) {
            console.error('[SoloBridge] Failed to save vault:', err);
            if (window.muShowToast) window.muShowToast("Failed to save: " + err.message);
          });
        }
      } else if (msg.type === 'SAVE_NOW_COMPLETE') {
        var saveTargetRealm = msg.realm !== undefined ? msg.realm : currentRealm;
        var persistDone = msg.saves
          ? persistSaveContainer(saveTargetRealm, msg.saves).catch(function (err) {
              console.error('[SoloBridge] Failed to save vault on SAVE_NOW:', err);
            })
          : Promise.resolve();
        persistDone.then(function () {
          if (quitSaveWaiters.length > 0) {
            var waiters = quitSaveWaiters.splice(0, quitSaveWaiters.length);
            waiters.forEach(function (resolve) { resolve(true); });
          }
          if (!msg.forQuit && window.muShowToast) {
            window.muShowToast(msg.success ? "Game & inventory saved successfully!" : "Game saved.");
          }
        });
      } else if (msg.type === 'SAVES_EXPORTED') {
        var exportRealm = msg.realm !== undefined ? msg.realm : currentRealm;
        if (msg.saves) {
          persistSaveContainer(exportRealm, msg.saves).catch(function () {});
        }
        if (msg.reason === 'download' && msg.saves) {
          if (isDesktopApp && window.muDesktop.exportSaveDialog) {
            window.muDesktop.exportSaveDialog(exportRealm, msg.saves).then(function (res) {
              if (res && res.saved && window.muShowToast) {
                window.muShowToast("Save exported successfully!");
              }
            }).catch(function (e) {
              console.error("Desktop export error:", e);
              if (window.muShowToast) window.muShowToast("Failed to export save file.");
            });
          } else {
            try {
              var dataStr = "data:text/json;charset=utf-8," + encodeURIComponent(JSON.stringify(msg.saves, null, 2));
              var dlAnchor = document.createElement('a');
              dlAnchor.setAttribute("href", dataStr);
              dlAnchor.setAttribute("download", "mu_solo_realm_" + exportRealm + "_save.musav");
              document.body.appendChild(dlAnchor);
              dlAnchor.click();
              dlAnchor.remove();
              if (window.muShowToast) window.muShowToast("Save exported successfully!");
            } catch (e) {
              console.error("Export error:", e);
              if (window.muShowToast) window.muShowToast("Failed to export save file.");
            }
          }
        }
      } else if (msg.type === 'PLAYER_CONNECTED') {
        console.log('[SoloBridge] Player connected to GameServer session:', msg.playerIndex);
      } else if (msg.type === 'PLAYER_DISCONNECTED') {
        console.log('[SoloBridge] Player session disconnected on server');
        if (typeof Module !== 'undefined' && Module._mu_net_push_disconnect) {
          Module._mu_net_push_disconnect();
        }
      } else if (msg.type === 'REALM_SWITCHED' || msg.type === 'DIFFICULTY_SET') {
        console.log('[SoloBridge] Realm switched confirmed by worker:', msg.mode);
        if (msg.mode !== undefined) {
          currentRealm = msg.mode;
          if (window.muUpdateRealmBadge) {
            window.muUpdateRealmBadge(msg.mode);
          }
        }
      } else if (msg.type === 'ERROR' || msg.type === 'SAVE_INTEGRITY_ERROR') {
        console.error('[SoloBridge] Server Worker Error:', msg.message, msg.stack);
        if (window.muShowToast) {
          window.muShowToast(`Server warning: ${msg.message}`);
        }
      }
    };

    loadSavedContainerAsync(difficulty).then(function (existingSaves) {
      if (!worker) return;
      worker.postMessage({
        action: 'INIT',
        payload: {
          saves: existingSaves,
          difficulty: difficulty
        }
      });
    }).catch(function (err) {
      console.error('[SoloBridge] Initial save load error:', err);
      if (worker) {
        worker.postMessage({
          action: 'INIT',
          payload: {
            saves: null,
            difficulty: difficulty
          }
        });
      }
    });
  }

  window.soloBridge = {
    flushQueue: function () {
      while (incomingQueue.length > 0) {
        const pkt = incomingQueue.shift();
        deliverPacketToClient(pkt);
      }
    },
    connect: function (realmMode) {
      console.log('[SoloBridge] Client requested GameServer connect for realm:', realmMode);
      if (realmMode === undefined || realmMode === null || realmMode < 0 || realmMode > 5) {
        realmMode = 0;
      }
      currentRealm = realmMode;
      if (window.muUpdateRealmBadge) {
        window.muUpdateRealmBadge(realmMode);
      }
      if (!worker) {
        pendingConnectRealm = realmMode;
        initServerWorker(realmMode);
        return;
      }
      if (!workerReady) {
        pendingConnectRealm = realmMode;
        return;
      }
      loadSavedContainerAsync(realmMode).then(function (existingSaves) {
        if (!worker || !workerReady) return;
        worker.postMessage({
          action: 'SWITCH_REALM',
          payload: {
            mode: realmMode,
            saves: existingSaves
          }
        });
        worker.postMessage({
          action: 'CONNECT_PLAYER',
          payload: { ip: '127.0.0.1' }
        });
      });
    },
    send: function (uint8Data) {
      if (!worker || !workerReady) {
        console.warn('[SoloBridge] Worker not ready to send packet');
        return;
      }
      // Copy once: a WASM heap view must never be transferred/detached.
      const bytes = new Uint8Array(uint8Data);
      worker.postMessage({
        action: 'SEND_PACKET',
        payload: { bytes: bytes }
      }, [bytes.buffer]);
    },
    disconnect: function () {
      if (worker && workerReady) {
        worker.postMessage({
          action: 'DISCONNECT_PLAYER',
          payload: { index: 0 }
        });
      }
    },
    getRealm: function () {
      return currentRealm;
    },
    saveNow: function () {
      if (worker && workerReady) {
        if (window.muShowToast) window.muShowToast("Saving game progress...");
        worker.postMessage({
          action: 'SAVE_NOW',
          payload: { realm: currentRealm }
        });
      } else {
        loadSavedContainerAsync(currentRealm).then(function (existing) {
          if (existing) {
            if (window.muShowToast) window.muShowToast(isDesktopApp ? "Vault saved on local disk!" : "Vault saved in browser storage!");
          } else {
            if (window.muShowToast) window.muShowToast("Server not ready to save yet.");
          }
        });
      }
    },
    exportSave: function () {
      if (worker && workerReady) {
        if (window.muShowToast) window.muShowToast("Preparing save export...");
        worker.postMessage({
          action: 'EXPORT_SAVES',
          payload: { realm: currentRealm, reason: 'download' }
        });
      } else {
        loadSavedContainerAsync(currentRealm).then(function (parsed) {
          if (!parsed) {
            if (window.muShowToast) window.muShowToast("No save data found to export.");
            return;
          }
          if (isDesktopApp && window.muDesktop.exportSaveDialog) {
            window.muDesktop.exportSaveDialog(currentRealm, parsed).then(function (res) {
              if (res && res.saved && window.muShowToast) {
                window.muShowToast("Save exported successfully!");
              }
            }).catch(function () {
              if (window.muShowToast) window.muShowToast("Failed to export save file.");
            });
            return;
          }
          var dataStr = "data:text/json;charset=utf-8," + encodeURIComponent(JSON.stringify(parsed, null, 2));
          var dlAnchor = document.createElement('a');
          dlAnchor.setAttribute("href", dataStr);
          dlAnchor.setAttribute("download", "mu_solo_realm_" + currentRealm + "_save.musav");
          document.body.appendChild(dlAnchor);
          dlAnchor.click();
          dlAnchor.remove();
          if (window.muShowToast) window.muShowToast("Save exported from storage!");
        }).catch(function () {
          if (window.muShowToast) window.muShowToast("No save data found to export.");
        });
      }
    },
    importSave: function (file) {
      if (!file) return;
      if (window.muShowToast) window.muShowToast("Reading save file...");
      var reader = new FileReader();
      reader.onload = function (e) {
        try {
          var content = e.target.result;
          var parsed = JSON.parse(content);
          if (!parsed || typeof parsed !== 'object') {
            throw new Error("Invalid save file structure");
          }
          persistSaveContainer(currentRealm, parsed).then(function () {
            console.log('[SoloBridge] Save imported for realm', currentRealm);
            if (window.muShowToast) window.muShowToast("Save imported! Reloading game engine...", 2000);
            setTimeout(function () {
              window.location.reload();
            }, 450);
          }).catch(function (persistErr) {
            console.error('[SoloBridge] Import save persist failed:', persistErr);
            alert("Failed to save imported file: " + persistErr.message);
          });
        } catch (err) {
          console.error('[SoloBridge] Import save failed:', err);
          alert("Failed to import save file: " + err.message + "\nPlease verify the file format.");
        }
      };
      reader.onerror = function () {
        if (window.muShowToast) window.muShowToast("Error reading save file.");
      };
      reader.readAsText(file);
    }
  };

  window.soloSaveGameNow = function () {
    if (window.soloBridge && window.soloBridge.saveNow) window.soloBridge.saveNow();
  };

  window.soloExportSave = function () {
    if (window.soloBridge && window.soloBridge.exportSave) window.soloBridge.exportSave();
  };

  window.soloImportSave = function (file) {
    if (window.soloBridge && window.soloBridge.importSave) window.soloBridge.importSave(file);
  };

  window.soloExitGame = function () {
    console.log('[SoloBridge] Exiting game and reloading cleanly...');
    if (worker && workerReady) {
      worker.postMessage({
        action: 'DISCONNECT_PLAYER',
        payload: { index: 0 }
      });
    }
    setTimeout(function () {
      window.location.reload();
    }, 350);
  };

  // Desktop graceful auto-save on window close / Cmd+Q / Alt+F4
  if (isDesktopApp && window.muDesktop.onQuitSaveRequest) {
    window.muDesktop.onQuitSaveRequest(function () {
      if (!worker || !workerReady) {
        window.muDesktop.confirmQuitSave(true);
        return;
      }
      new Promise(function (resolve) {
        quitSaveWaiters.push(resolve);
        worker.postMessage({
          action: 'SAVE_NOW',
          payload: { realm: currentRealm, forQuit: true }
        });
        setTimeout(function () { resolve(false); }, 3500);
      }).then(function (ok) {
        window.muDesktop.confirmQuitSave(ok);
      });
    });
  }

  // Pre-initialize server worker in background while assets load
  initServerWorker(0);
})();

// ── 4w. Multiplayer Gateway Bridge (WebSocket) ─────────────────────────────
// Active only when the gateway (gateway/server.cjs) injected window.MU_GATEWAY
// into index.html. Same window.soloBridge surface as the worker bridge: the
// client wasm calls connect/send/disconnect; bytes are the raw MU stream.

(function () {
  var cfg = window.MU_GATEWAY;
  if (!cfg) return;
  var PUSH_CHUNK = 65536; // _mu_net_push_packet drops anything larger
  var ws = null;
  var gen = 0;            // socket generation: events of older sockets are ignored
  var pendingOut = [];    // sends issued before the socket opened
  var incomingQueue = [];
  var runtimeReady = false;
  var realm = (cfg.difficulty | 0) >= 0 && (cfg.difficulty | 0) <= 5 ? (cfg.difficulty | 0) : 0;
  // Close codes after which this page must not reconnect (gateway/server.cjs CLOSE).
  // The client's auto-reconnect would otherwise open a new socket and kick the
  // newer session back. Only a page reload clears the block.
  var TERMINAL_CLOSE = {
    4000: 'You logged out.',
    4001: 'This account is now playing in another window.',
    4002: 'The server is full.',
    4008: 'The connection was closed after a protocol error.',
    4009: 'The connection was closed: too many packets.'
  };
  var blocked = null; // message once a terminal close was received

  // Game asset pack from a CDN (gateway MU_ASSET_BASE_URL, docs/DOCKER.md
  // "Client asset on GitHub Pages"). cfg.assetUrl holds the sha256 of the
  // gateway's own shell_login.data, so both copies have the same bytes.
  // Module.locateFile (section 6) gives that URL to the file packager in
  // shell_login.js, and its fetch() of it is answered here: the CDN response,
  // streamed through; if the CDN fails (network error, non-2xx), the gateway's
  // copy. If the CDN download breaks off or ends short, the rest comes from the
  // gateway with a Range request from that offset, so the packager still sees
  // one complete download and bytes already received are not fetched again.
  // web/sw.js caches the CDN copy (cache-first, kept across version bumps).
  var assetSize = Number(cfg.assetSize) || 0;
  var assetUrl = typeof cfg.assetUrl === 'string' && assetSize > 0 &&
    /^https:\/\/[^\s"'<>\\]+\/assets\/[0-9a-f]{64}\/shell_login\.data$/.test(cfg.assetUrl) &&
    typeof ReadableStream === 'function' && typeof Response === 'function' ? cfg.assetUrl : null;
  if (assetUrl) {
    var gatewayPackUrl = 'shell_login.data?t=' + BUILD_VERSION; // what locateFile returns without a CDN
    var baseFetch = window.fetch;

    var packFromGateway = function (offset) {
      var init = { credentials: 'same-origin' };
      if (offset > 0) init.headers = { Range: 'bytes=' + offset + '-' };
      return baseFetch.call(window, gatewayPackUrl, init);
    };

    var resumingBody = function (reader) {
      var got = 0;          // bytes passed on to the packager
      var skip = 0;         // bytes to drop from a gateway answer that ignored the Range header
      var resumed = false;
      function resume(why) {
        if (resumed) return Promise.reject(why);
        resumed = true;
        console.warn('[GatewayBridge] game assets from ' + assetUrl + ' stopped at ' + got + ' of ' + assetSize +
          ' bytes (' + (why && why.message) + '); fetching the rest from this server');
        reader.cancel().catch(function () { });
        return packFromGateway(got).then(function (res) {
          if (res.status === 206) skip = 0;
          else if (res.status === 200) skip = got;
          else throw new Error('HTTP ' + res.status + ' from this server');
          reader = res.body.getReader();
        });
      }
      function step(controller) {
        return reader.read().then(function (r) {
          if (r.done) {
            if (got === assetSize) return controller.close();
            return resume(new Error('ended early')).then(function () { return step(controller); });
          }
          var chunk = r.value;
          if (skip > 0) {
            var n = Math.min(skip, chunk.length);
            skip -= n;
            chunk = chunk.subarray(n);
            if (!chunk.length) return step(controller);
          }
          if (got + chunk.length > assetSize) throw new Error('game assets are larger than ' + assetSize + ' bytes');
          got += chunk.length;
          controller.enqueue(chunk);
        }, function (err) {
          if (got === assetSize) return controller.close(); // every byte arrived: nothing to resume (a Range from the end is a 416)
          return resume(err).then(function () { return step(controller); });
        });
      }
      return new ReadableStream({
        pull: step,
        cancel: function (reason) { return reader.cancel(reason); }
      });
    };

    // Content-Length: the uncompressed size (the CDN may gzip), for the progress bar.
    var packHeaders = function () {
      return { 'Content-Type': 'application/octet-stream', 'Content-Length': String(assetSize) };
    };

    // A page the service worker does not control yet (first visit) fetches the
    // pack past web/sw.js, so the worker would download it again for
    // ENSURE_OFFLINE_PACK. Instead the page stores its own (complete, possibly
    // resumed) download in the worker's pack cache; muEnsureOfflinePack (section
    // 4) waits for window.muAssetPackStored, so the worker finds it there.
    var storePack = function (body) {
      return window.caches.open('mu-asset-pack').then(function (c) { // PACK_CACHE in web/sw.js
        return c.put(assetUrl, new Response(body, { status: 200, headers: packHeaders() })).then(function () {
          return c.keys();
        }).then(function (keys) {
          var href = new URL(assetUrl).href;
          return Promise.all(keys.filter(function (k) { return k.url !== href; }).map(function (k) { return c.delete(k); }));
        });
      }).catch(function (err) {
        console.warn('[GatewayBridge] could not cache the game assets (' + (err && err.message) + ')');
      });
    };

    var fetchPack = function () {
      var sw = navigator.serviceWorker;
      var uncontrolled = !!(sw && !sw.controller && window.caches);
      return baseFetch.call(window, assetUrl, { mode: 'cors', credentials: 'omit', referrerPolicy: 'no-referrer' }).then(function (res) {
        if (!res.ok || !res.body) {
          if (res.body) res.body.cancel().catch(function () { });
          throw new Error('HTTP ' + res.status);
        }
        var body = resumingBody(res.body.getReader());
        if (uncontrolled) {
          var branches = body.tee(); // both branches share the chunks: no copy of the pack
          body = branches[0];
          window.muAssetPackStored = storePack(branches[1]);
        }
        return new Response(body, { status: 200, headers: packHeaders() });
      }).catch(function (err) {
        console.warn('[GatewayBridge] game assets from ' + assetUrl + ' failed (' + (err && err.message) + '); using this server');
        return packFromGateway(0);
      });
    };

    window.muAssetUrl = assetUrl;
    window.fetch = function (input) {
      if (input === assetUrl) return fetchPack();
      return baseFetch.apply(window, arguments);
    };
  }

  function wsUrl() {
    return (window.location.protocol === 'https:' ? 'wss:' : 'ws:') + '//' + window.location.host + (cfg.ws || '/ws');
  }

  // Reloads the page so Cloudflare Access (Access mode) can show its login again,
  // at most once per SESSION_RELOAD_MS (sessionStorage) to never loop. Without
  // sessionStorage nothing guards against a loop, so it does not reload.
  // Returns true when it reloaded.
  var SESSION_RELOAD_KEY = 'muSessionReloadAt';
  var SESSION_RELOAD_MS = 60000;
  function reloadForLogin() {
    try {
      var now = Date.now();
      var last = Number(window.sessionStorage.getItem(SESSION_RELOAD_KEY)) || 0;
      if (now >= last && now - last < SESSION_RELOAD_MS) return false;
      window.sessionStorage.setItem(SESSION_RELOAD_KEY, String(now));
    } catch (e) {
      return false;
    }
    window.location.reload();
    return true;
  }

  // A closed socket may mean the login session expired: go back to the form
  // (password mode: 401) or reload (Access mode: an expired Access session is
  // a redirect to the Access login, or a network error when it is blocked).
  function checkSession(afterClose) {
    return fetch('/api/session', { credentials: 'same-origin', cache: 'no-store', redirect: 'manual' }).then(function (res) {
      if (res.type === 'opaqueredirect') {
        reloadForLogin();
        return false;
      }
      if (res.status === 401) window.location.replace('/login.html');
      return res.ok;
    }).catch(function () {
      // A network error. While a recovery runs, pollHealth decides (it also
      // catches an Access redirect of /healthz); offline, a reload would only
      // show the browser's error page.
      var offline = typeof navigator !== 'undefined' && navigator && navigator.onLine === false;
      if (afterClose && !recovery && !offline) reloadForLogin();
      return true;
    });
  }

  function deliver(bytes) {
    if (!runtimeReady) {
      incomingQueue.push(bytes);
      return;
    }
    var heap = window.HEAPU8 || Module.HEAPU8;
    for (var off = 0; off < bytes.length; off += PUSH_CHUNK) {
      var chunk = bytes.subarray(off, Math.min(off + PUSH_CHUNK, bytes.length));
      heap.set(chunk, Module._mu_net_get_push_buffer());
      Module._mu_net_push_packet(chunk.length);
    }
  }

  function showBlockedOverlay(msg) {
    cancelRecovery();
    if (window.muShowToast) window.muShowToast(msg + ' Reload the page to play here.', 600000);
    if (!document.createElement || !document.body || document.getElementById('muSessionEnded')) return;
    var box = document.createElement('div');
    box.id = 'muSessionEnded';
    box.setAttribute('role', 'alertdialog');
    box.style.cssText = 'position:fixed;inset:0;z-index:100000;display:flex;flex-direction:column;align-items:center;' +
      'justify-content:center;gap:16px;background:rgba(0,0,0,.85);color:#eee;font:16px sans-serif;text-align:center;padding:24px';
    var text = document.createElement('div');
    text.textContent = msg;
    var btn = document.createElement('button');
    btn.textContent = 'Play here';
    btn.style.cssText = 'padding:8px 20px;font:inherit;cursor:pointer';
    btn.onclick = function () { window.location.reload(); };
    box.appendChild(text);
    box.appendChild(btn);
    document.body.appendChild(box);
  }

  // Recovery after a server restart or a lost connection. The client's own
  // reconnect (src/client/src/Net/Reconnect.cpp) never runs in gateway mode:
  // it only follows a typed login, and here the login is automatic, so the
  // client just prints "You have been disconnected" and stays there. So when
  // the socket closes with a code that is not a terminal gateway decision
  // (TERMINAL_CLOSE) - 1001 on shutdown, 1006 when the network or the process
  // drops, 1011-1013, 4003 when the GameServer ended the session on its own
  // (CloseClient), a half-open socket (HALF_OPEN_MS) ... - the page polls
  // GET /healthz and reloads once it answers {ok:true}; the new page logs in
  // again. Our own closes never get here: disconnect, connect and exit bump
  // `gen` first (so do the client's intentional 4003 cases, "Switch server"
  // and a GM /disconnect: its Recv_LogOut closes the socket before the
  // gateway's close arrives), and exit also sets `exiting`. Other 4xxx codes
  // (none today) only show a toast.
  var RECOVERY_POLL_MS = 3000;
  var RECOVERY_LIMIT_MS = 10 * 60 * 1000;
  var RESTART_MSG = 'Server restarting - reconnecting automatically...';  // 1001: the gateway is shutting down
  var LOST_MSG = 'Connection lost - reconnecting automatically...';       // anything else
  // Half-open detection: a socket whose peer vanished (network switch, NAT or
  // proxy timeout, sleep) can stay OPEN for minutes with nothing arriving, and
  // browsers answer the gateway's pings without telling the page. The gateway
  // also sends a small text frame every 20 s (gateway/server.cjs KEEPALIVE_TEXT),
  // so an open socket silent for HALF_OPEN_MS is closed here and recovered.
  var HALF_OPEN_MS = 45000;
  var HALF_OPEN_CHECK_MS = 5000;
  var lastRx = 0;         // Date.now() of the current socket's last message
  var watchTimer = null;
  var unloading = false; // the browser closes the socket itself on unload
  var exiting = false;   // soloExitGame
  // While set, no other recovery starts: { timer, deadline, armed, done, reloading }.
  // `armed`: a healthy server may reload the page. True once the lost socket
  // had been open or a poll saw the server down, so a socket the gateway
  // refuses while healthy (rate limit, proxy) never turns into a reload loop.
  var recovery = null;
  var recoveryText = null;

  window.addEventListener('pagehide', function () {
    unloading = true;
    if (recovery && recovery.timer) {
      clearTimeout(recovery.timer);
      recovery.timer = null;
    }
  });
  window.addEventListener('beforeunload', function () { unloading = true; });
  window.addEventListener('pageshow', function (ev) {
    if (!ev || !ev.persisted) return;
    unloading = false; // back from the bfcache: resume a recovery the pagehide paused
    if (recovery && !recovery.done && !recovery.timer) recovery.timer = setTimeout(pollHealth, RECOVERY_POLL_MS);
  });

  // Small non-blocking box over the top bar (.mu-toast styles), with a button.
  function showRecoveryBox(msg) {
    if (!document.createElement || !document.body) return;
    if (!document.getElementById('muReconnect')) {
      var box = document.createElement('div');
      box.id = 'muReconnect';
      box.className = 'mu-toast mu-toast-action show';
      box.setAttribute('role', 'status');
      recoveryText = document.createElement('span');
      var btn = document.createElement('button');
      btn.type = 'button';
      btn.textContent = 'Reload now';
      btn.onclick = function () { window.location.reload(); };
      box.appendChild(recoveryText);
      box.appendChild(btn);
      document.body.appendChild(box);
    }
    if (recoveryText) recoveryText.textContent = msg;
  }

  function hideRecoveryBox() {
    var box = document.getElementById('muReconnect');
    if (box && box.parentNode) box.parentNode.removeChild(box);
    recoveryText = null;
  }

  // Returns true when a recovery runs (a new one or the one already running).
  function startRecovery(opened, msg) {
    if (unloading || exiting || blocked) return false;
    if (recovery) {
      if (opened) recovery.armed = true;
      return true;
    }
    recovery = { timer: null, deadline: Date.now() + RECOVERY_LIMIT_MS, armed: !!opened, done: false };
    console.log('[GatewayBridge] Waiting for the server to come back');
    showRecoveryBox(msg || LOST_MSG);
    recovery.timer = setTimeout(pollHealth, RECOVERY_POLL_MS);
    return true;
  }

  function stopRecovery() {
    if (!recovery) return;
    if (recovery.timer) clearTimeout(recovery.timer);
    recovery.timer = null;
    recovery.done = true;
  }

  function cancelRecovery() {
    stopRecovery();
    recovery = null;
    hideRecoveryBox();
  }

  function pollHealth() {
    var r = recovery;
    if (!r || r.done) return;
    r.timer = null;
    fetch('/healthz', { cache: 'no-store', redirect: 'manual', credentials: 'same-origin' }).then(function (res) {
      if (res.type === 'opaqueredirect') return 'login'; // Cloudflare Access session expired
      if (res.status !== 200) return 'down';             // 503 while shutting down or not ticking
      return res.json().then(function (body) { return body && body.ok === true ? 'up' : 'down'; });
    }).catch(function () {
      return 'down';
    }).then(function (state) {
      if (r !== recovery || r.done || unloading) return; // unloading: pageshow resumes it
      if (state === 'login' && reloadForLogin()) {
        r.reloading = true;
        return stopRecovery();
      }
      if (state === 'up' && r.armed) {
        r.reloading = true;
        stopRecovery();
        showRecoveryBox('Server is back - reloading...');
        window.location.reload();
        return;
      }
      if (state === 'down') r.armed = true;
      if (Date.now() >= r.deadline) {
        stopRecovery();
        showRecoveryBox('The server did not come back. Reload the page to try again.');
        return;
      }
      r.timer = setTimeout(pollHealth, RECOVERY_POLL_MS);
    });
  }

  function stopWatch() {
    if (watchTimer) clearTimeout(watchTimer);
    watchTimer = null;
  }

  // Runs every HALF_OPEN_CHECK_MS while the current socket is open.
  function watchSocket() {
    watchTimer = null;
    if (!ws || ws.readyState !== WebSocket.OPEN) return;
    if (Date.now() - lastRx < HALF_OPEN_MS) {
      watchTimer = setTimeout(watchSocket, HALF_OPEN_CHECK_MS);
      return;
    }
    console.warn('[GatewayBridge] Nothing from the server for ' + (HALF_OPEN_MS / 1000) + ' s: closing the socket');
    closeCurrent(1000, 'No data from the server'); // its own close event is then ignored (gen)
    socketLost(1006, '', true);
  }

  // The current socket is gone (closed, or closed here as half-open).
  function socketLost(code, reason, opened) {
    if (Object.prototype.hasOwnProperty.call(TERMINAL_CLOSE, code)) {
      blocked = TERMINAL_CLOSE[code];
      showBlockedOverlay(blocked);
    } else {
      // Not a terminal gateway decision: a server restart, a lost connection or
      // a session the GameServer ended (4003). Other 4xxx codes: a toast only.
      var recovering = (code < 4000 || code > 4999 || code === 4003) &&
        startRecovery(opened, code === 1001 ? RESTART_MSG : LOST_MSG);
      if (!recovering && window.muShowToast) {
        window.muShowToast(reason ? ('Disconnected: ' + reason) : 'Disconnected from the server', 4000);
      }
    }
    if (runtimeReady && Module._mu_net_push_disconnect) Module._mu_net_push_disconnect();
    checkSession(true);
  }

  function closeCurrent(code, reason) {
    var old = ws;
    ws = null;
    gen++;
    pendingOut = [];
    stopWatch();
    if (old && (old.readyState === WebSocket.CONNECTING || old.readyState === WebSocket.OPEN)) {
      try { old.close(code || 1000, reason || ''); } catch (e) { }
    }
    return old;
  }

  window.soloBridge = {
    flushQueue: function () {
      runtimeReady = true;
      while (incomingQueue.length > 0) deliver(incomingQueue.shift());
    },
    // The realm the client picked is ignored: the gateway runs one world.
    connect: function () {
      closeCurrent();
      if (blocked) {
        // Fail the attempt locally (FD_CLOSE), so the client's reconnect gives up.
        setTimeout(function () {
          if (runtimeReady && Module._mu_net_push_disconnect) Module._mu_net_push_disconnect();
        }, 0);
        return;
      }
      var myGen = gen;
      var opened = false;
      var sock = new WebSocket(wsUrl());
      sock.binaryType = 'arraybuffer';
      ws = sock;
      sock.onopen = function () {
        if (myGen !== gen) return;
        opened = true;
        // A reconnect got through: the page need not reload.
        if (recovery && !recovery.reloading) cancelRecovery();
        lastRx = Date.now();
        stopWatch();
        watchTimer = setTimeout(watchSocket, HALF_OPEN_CHECK_MS);
        var queued = pendingOut;
        pendingOut = [];
        for (var i = 0; i < queued.length; i++) sock.send(queued[i]);
      };
      sock.onmessage = function (ev) {
        if (myGen !== gen) return;
        lastRx = Date.now();
        if (typeof ev.data === 'string') return; // the gateway's keepalive (KEEPALIVE_TEXT)
        deliver(new Uint8Array(ev.data));
      };
      sock.onclose = function (ev) {
        if (myGen !== gen) return;
        ws = null;
        pendingOut = [];
        stopWatch();
        console.log('[GatewayBridge] Socket closed:', ev.code, ev.reason);
        socketLost(ev.code, ev.reason, opened);
      };
    },
    send: function (uint8Data) {
      // Copy: the argument is a view into the client wasm heap.
      var bytes = new Uint8Array(uint8Data);
      if (!ws) return;
      if (ws.readyState === WebSocket.OPEN) ws.send(bytes);
      else if (ws.readyState === WebSocket.CONNECTING) pendingOut.push(bytes);
    },
    disconnect: function () {
      closeCurrent(1000, 'Client disconnect');
    },
    getRealm: function () {
      return realm;
    },
    // Saves live on the server; it saves on its own and on disconnect.
    saveNow: function () { },
    exportSave: function () { },
    importSave: function () { }
  };

  // Server list: only the realm this server runs. The client's main() fills a
  // table of 6 realms (src/client/browser/shell_login.cpp): slot i at i*0x21e,
  // name at +0, channel count at +0x14 (0 hides the slot), channel_id (WORD,
  // = realm index) at +0x2c. The server's slot is copied to slot 0 and the rest
  // hidden. A click on slot 0 connects with realm 0, which connect() ignores.
  // shortcut: patches the client's hardcoded table layout in its heap; upgrade:
  // rebuild the client with a server list sent by the gateway.
  var REALM_STRIDE = 0x21e;
  var REALM_NAMES = ['Arcadia [Easy]', 'Valhalla [Medium]', 'Asgard [Hard]',
    'Elysium [Easy FUN]', 'Olympus [Med FUN]', 'Atlantis [Hard FUN]'];

  function realmSlotAt(heap, base, i) {
    var off = base + i * REALM_STRIDE;
    var name = REALM_NAMES[i];
    if (off + 0x2e > heap.length) return false;
    for (var k = 0; k < name.length; k++) if (heap[off + k] !== name.charCodeAt(k)) return false;
    return heap[off + name.length] === 0 && heap[off + 0x14] === 1 &&
      (heap[off + 0x2c] | (heap[off + 0x2d] << 8)) === i;
  }

  window.muKeepServerRealm = function () {
    var heap = Module.HEAPU8;
    var found = [];
    var first = REALM_NAMES[0].charCodeAt(0);
    for (var at = heap ? heap.indexOf(first) : -1; at !== -1 && found.length < 2; at = heap.indexOf(first, at + 1)) {
      var all = true;
      for (var i = 0; i < REALM_NAMES.length && all; i++) all = realmSlotAt(heap, at, i);
      if (all) found.push(at);
    }
    if (found.length !== 1) {
      console.warn('[GatewayBridge] Realm table not found exactly once (' + found.length + '): server list left as is');
      return false;
    }
    var base = found[0];
    heap.copyWithin(base, base + realm * REALM_STRIDE, base + (realm + 1) * REALM_STRIDE);
    for (var s = 1; s < REALM_NAMES.length; s++) heap[base + s * REALM_STRIDE + 0x14] = 0;
    return true;
  };

  // Info modal, "Server Realms" tab: only this server's realm card.
  (function () {
    var pane = document.getElementById('tabRealms');
    if (!pane) return;
    var keep = ['realm-easy', 'realm-medium', 'realm-hard', 'realm-fun-easy', 'realm-fun-medium', 'realm-fun-hard'][realm];
    var cards = pane.querySelectorAll('.mu-realm-card');
    for (var i = 0; i < cards.length; i++) {
      if (!cards[i].classList.contains(keep)) cards[i].style.display = 'none';
    }
    var title = pane.querySelector('.mu-section-title');
    if (title) title.textContent = 'Server Realm';
    var sub = pane.querySelector('.mu-section-sub');
    if (sub) sub.textContent = 'This server runs a single realm, shared by every player on it.';
    var tabBtn = document.querySelector ? document.querySelector('[data-tab="tabRealms"]') : null;
    if (tabBtn) tabBtn.textContent = '⚔️ Server Realm';
  })();

  window.soloSaveGameNow = function () { };
  window.soloExportSave = function () { };
  window.soloImportSave = function () { };

  window.soloExitGame = function () {
    console.log('[GatewayBridge] Exiting game and reloading...');
    exiting = true;
    cancelRecovery();
    var old = closeCurrent(1000, 'Exit');
    var reloaded = false;
    function reload() {
      if (reloaded) return;
      reloaded = true;
      window.location.reload();
    }
    // The server saves the character when it sees the close; wait for it briefly.
    if (old && old.readyState !== WebSocket.CLOSED) old.addEventListener('close', reload);
    setTimeout(reload, old ? 1500 : 0);
  };

  checkSession();
})();

// ── 4a. Offline PWA Service Worker & Desktop Storage Info ──────────────────

(function () {
  var isDesktopApp = !!(window.muDesktop && window.muDesktop.isDesktop) || window.location.protocol === 'app:';

  if (isDesktopApp) {
    if (window.muDesktop && window.muDesktop.getInfo) {
      window.muDesktop.getInfo().then(function (info) {
        var desc = document.getElementById('muSaveStorageDesc');
        if (desc && info && info.savesDir) {
          desc.innerHTML = 'Desktop Offline Mode: all saves are stored directly on your local disk at <code>' +
            info.savesDir.replace(/&/g, '&amp;').replace(/</g, '&lt;') +
            '</code>, encrypted with AES-GCM-256 and verified with SHA-256. Progress is also saved automatically when closing the app.';
        }
      }).catch(function () {});
    }
    return;
  }

  // Browser PWA support: register Service Worker & handle install prompt
  var deferredInstallPrompt = null;
  var btnInstall = document.getElementById('muBtnInstallPwa');

  window.addEventListener('beforeinstallprompt', function (e) {
    e.preventDefault();
    deferredInstallPrompt = e;
    if (btnInstall) {
      btnInstall.style.display = '';
    }
  });

  window.addEventListener('appinstalled', function () {
    deferredInstallPrompt = null;
    if (btnInstall) btnInstall.style.display = 'none';
    if (window.muShowToast) window.muShowToast("MU Online Solo Classic installed for offline play!");
  });

  if (btnInstall) {
    btnInstall.addEventListener('click', function (e) {
      e.preventDefault();
      if (!deferredInstallPrompt) return;
      deferredInstallPrompt.prompt();
      deferredInstallPrompt.userChoice.then(function () {
        deferredInstallPrompt = null;
        btnInstall.style.display = 'none';
      }).catch(function () {});
    });
  }

  var canUseSw = 'serviceWorker' in navigator &&
    (window.location.protocol === 'https:' ||
     window.location.hostname === 'localhost' ||
     window.location.hostname === '127.0.0.1');

  if (canUseSw) {
    window.addEventListener('load', function () {
      navigator.serviceWorker.register('./sw.js', { scope: './' }).then(function (reg) {
        console.log('[PWA] Service Worker registered:', reg.scope);
      }).catch(function (err) {
        console.warn('[PWA] Service Worker registration failed:', err);
      });

      if (navigator.storage && navigator.storage.persist) {
        navigator.storage.persist().catch(function () {});
      }
    });

    navigator.serviceWorker.addEventListener('message', function (event) {
      var msg = event.data;
      if (msg && msg.type === 'OFFLINE_READY' && msg.cached) {
        console.log('[PWA] Offline data pack cached and ready (' + (msg.version || '') + ').');
      }
    });
  }

  window.muEnsureOfflinePack = function () {
    if (!canUseSw || !navigator.serviceWorker) return;
    var msg = { type: 'ENSURE_OFFLINE_PACK' };
    // Gateway with a CDN copy (section 4w): cache that one, not the gateway's.
    if (window.muAssetUrl) msg.url = window.muAssetUrl;
    var send = function () {
      var ctrl = navigator.serviceWorker.controller;
      if (ctrl) {
        ctrl.postMessage(msg);
      } else if (navigator.serviceWorker.ready) {
        navigator.serviceWorker.ready.then(function (reg) {
          if (reg && reg.active) {
            reg.active.postMessage(msg);
          }
        }).catch(function () {});
      }
    };
    // First visit with a CDN copy: the page is storing its download (section 4w,
    // never rejects); the worker then finds it cached instead of fetching it again.
    if (window.muAssetPackStored) window.muAssetPackStored.then(send);
    else send();
  };
})();

// ── 4b. Top Bar Controls & System Utilities ────────────────────────────────

window.muShowToast = function (msg, duration) {
  var toast = document.getElementById('muToast');
  if (!toast) return;
  toast.textContent = msg;
  toast.classList.add('show');
  if (toast._timer) clearTimeout(toast._timer);
  toast._timer = setTimeout(function () {
    toast.classList.remove('show');
    toast._timer = null;
  }, duration || 2500);
};

// The client's own state, read from its heap (web/shell_login.wasm cannot be
// rebuilt here). The numbers are the addresses of C++ globals in this exact
// build, found with `llvm-objdump -d web/shell_login.wasm` (the name section
// keeps function names): each one is the `i32.const 0; i32.load <address>` of
// a function that reads that global in src/client/src.
// - SceneFlag, InputEnable, GuildInputEnable, GoldInputEnable, ErrorMessage,
//   InputText, InputLength, InputIndex: Input_OnWindowMessage
//   (Input_WndProc.cpp).
// - SelectedCharacter, CharactersClient, Hero:
//   Chat_TrySendPartyRequest (Chat_InputTick.cpp).
// - the whisper bar switch (F3, DAT_00559bf0): Chat_SendChatLine.
// gateway/test/client-bridge.test.cjs checks that the wasm still reads each
// address, so a rebuilt client fails the tests instead of reading garbage.
// An entity is 916 bytes: [0] alive, [2] model (short, 390 = a player),
// [132] kind (1 = player), [449] name (10 chars), [476] the server's index
// (WORD), [847] transformed by a ring.
// shortcut: reads fixed heap addresses; upgrade: export these from the client.
(function () {
  var A = {
    sceneFlag: 8533168,         // int, 5 = in the world
    selectedCharacter: 8535204, // int, the entity under the mouse, -1 none
    characters: 11153176,       // pointer to 400 entities
    hero: 11153184,             // pointer to the player's own entity
    inputEnable: 8633064,       // int, the chat (or login) text box is open
    guildInput: 16787000,       // char, guild name box
    imeMode: 16787001,          // char
    goldInput: 16787002,        // char, a Zen amount box
    errorMessage: 16647312,     // int, 126/152 ask for a code
    inputText: 16788448,        // char[slot][256]; slot 1 is the whisper name
    inputIndex: 16787004,       // int, the slot that gets the keys
    inputLength: 16788400,      // int[slot]
    whisperOn: 8533980          // int, the whisper bar is shown (F3)
  };
  var STRIDE = 916, ENTITIES = 400;

  function heap() {
    var M = window.Module;
    var h = M && M.HEAPU8;
    return h && h.length > A.inputText + 512 && h.length > A.characters + 8 ? h : null;
  }
  function i32(h, a) { return h[a] | (h[a + 1] << 8) | (h[a + 2] << 16) | (h[a + 3] << 24); }
  function put32(h, a, v) { h[a] = v & 255; h[a + 1] = (v >> 8) & 255; h[a + 2] = (v >> 16) & 255; h[a + 3] = (v >>> 24) & 255; }

  window.muGame = {
    ADDR: A,
    inWorld: function () {
      var h = heap();
      return !!h && i32(h, A.sceneFlag) === 5;
    },
    // A text box of the client has the keyboard: letters must reach it.
    typing: function () {
      var h = heap();
      if (!h) return true;
      var err = i32(h, A.errorMessage);
      return i32(h, A.inputEnable) !== 0 || h[A.guildInput] !== 0 || h[A.imeMode] !== 0 ||
        h[A.goldInput] !== 0 || err === 126 || err === 152;
    },
    // The other player under the mouse as of the last frame: { index, name }.
    playerUnderMouse: function () {
      var h = heap();
      if (!h) return null;
      var sel = i32(h, A.selectedCharacter);
      var base = i32(h, A.characters) >>> 0;
      if (sel < 0 || sel >= ENTITIES || !base || base + ENTITIES * STRIDE > h.length) return null;
      var e = base + sel * STRIDE;
      if (e === (i32(h, A.hero) >>> 0) || !h[e] || h[e + 132] !== 1) return null;
      if ((h[e + 2] | (h[e + 3] << 8)) !== 390 && !h[e + 847]) return null;
      var name = '';
      for (var i = 0; i < 10 && h[e + 449 + i]; i++) name += String.fromCharCode(h[e + 449 + i]);
      if (!name) return null;
      return { index: h[e + 476] | (h[e + 477] << 8), name: name };
    },
    // Puts the name in the chat's whisper box, shows that box (F3) and gives
    // the keys to the message box (Enter opens the chat only while that box
    // is empty and has the keys).
    setWhisperName: function (name) {
      var h = heap();
      if (!h) return false;
      var at = A.inputText + 256;
      for (var i = 0; i < 11; i++) h[at + i] = i < name.length ? name.charCodeAt(i) & 255 : 0;
      put32(h, A.inputLength + 4, name.length);
      put32(h, A.whisperOn, 1);
      put32(h, A.inputIndex, 0);
      return true;
    },
    chatOpen: function () {
      var h = heap();
      return !!h && i32(h, A.inputEnable) !== 0;
    }
  };
})();

// Auto: holds the right button for the player (F9 or the Auto button). The
// skill goes where the mouse points, as with the real button held (the client
// re-picks the target under the cursor while it is down:
// src/client/src/Input/Mouse_Hover.cpp), so an Elf's arrows keep the
// direction the player aims.
// - Moving the mouse does not stop it, and it stays on until it is toggled
//   again.
// - Left clicks on the game stay normal clicks (walk, loot, windows): the
//   right button is let go while the left one is down and pressed again on
//   the first frame after it comes up.
// - It keeps going with the tab hidden or the window covered: section 9 runs
//   the frames while window.muKeepRunning() is true.
// Mouse lock (F8 or the Lock button), apart from Auto: the game's cursor stays
// on one spot and the game gets no mouse at all (moves, clicks, wheel), so
// moving the mouse never changes Auto's aim. The spot is where the mouse is on
// the game when F8 is pressed; with the button (the mouse is on the top bar
// then) it is where the mouse last rested on the game. The top bar and the
// keyboard keep working, and the real pointer shows over the game.
// The client's own Auto mode (_mu_auto_attack) pins the cursor to the middle
// of the screen every frame and drops real right clicks, so it stays off.
// _mu_rbutton(1) also puts the cursor in the middle unless _mu_cursor was
// called once (shell_login.cpp g_cursorSet): before a press the page hands the
// client the mouse's own position (or the locked spot), computed as the
// client's note_mouse does, whenever it changed since the last press.
// Right before each frame (section 9 calls window.muBeforeFrame) the page
// presses the right button again every AUTO_PRESS_MS (a press while it is
// already down changes nothing; it restores it after a real right click's
// release). The client drops a hold that lasts an hour (Combat.cpp, 3600 s),
// so every AUTO_RENEW_MS the button is let go for AUTO_GAP_MS, enough for
// logic steps (40 ms each) to see it up and restart that count.
(function () {
  var AUTO_PRESS_MS = 120, AUTO_RENEW_MS = 10 * 60 * 1000, AUTO_GAP_MS = 150;
  var REST_MS = 300; // the mouse still for this long on the game is "resting"
  var active = false, down = false, locked = false;
  var lastPress = -Infinity, heldSince = -Infinity, gapUntil = -Infinity;
  var left = false;
  var mouseX = -1, mouseY = -1, moved = false; // the mouse on the game, 640x480 layout
  var overGame = false, lastMoveAt = -Infinity, restX = -1, restY = -1;
  var spotX = 320, spotY = 240; // the locked spot
  var now = (typeof performance !== 'undefined' && performance.now)
    ? function () { return performance.now(); } : function () { return Date.now(); };

  window.muAutoAttackActive = false;
  window.muMouseLocked = false;
  window.muKeepRunning = function () { return active; };

  function rbutton(M, on) {
    M._mu_rbutton(on ? 1 : 0);
    down = on;
  }

  function showState() {
    var btn = document.getElementById('muBtnAutoAttack');
    var playIcon = btn && btn.querySelector ? btn.querySelector('.mu-icon-play') : null;
    var stopIcon = btn && btn.querySelector ? btn.querySelector('.mu-icon-stop') : null;
    var textSpan = document.getElementById('muAutoAttackText');
    if (btn && btn.classList) btn.classList.toggle('active', active);
    if (playIcon) playIcon.style.display = active ? 'none' : 'block';
    if (stopIcon) stopIcon.style.display = active ? 'block' : 'none';
    if (textSpan) textSpan.textContent = active ? 'Stop' : 'Auto';
    if (btn) btn.title = active
      ? 'Stop Auto-Attack (F9)'
      : 'Start Auto-Attack (F9): holds the right button; the skill goes where the mouse points. Keeps going in the background.';
  }

  function showLock() {
    var btn = document.getElementById('muBtnMouseLock');
    if (btn) {
      if (btn.classList) btn.classList.toggle('active', locked);
      if (btn.setAttribute) btn.setAttribute('aria-pressed', locked ? 'true' : 'false');
      btn.title = locked
        ? 'Unlock the mouse (F8): the game gets the mouse again'
        : 'Lock the mouse (F8): the game cursor stays where it is and the game ignores the mouse';
    }
    var text = document.getElementById('muMouseLockText');
    if (text) text.textContent = locked ? 'Unlock' : 'Lock';
    var canvas = document.getElementById('canvas');
    if (canvas && canvas.style) canvas.style.cursor = locked ? 'default' : '';
  }

  window.muBeforeFrame = function () {
    if (!active) return;
    var M = window.Module;
    if (!M || !M._mu_rbutton) return;
    var t = now();
    if ((left && !locked) || t < gapUntil) {
      if (down) rbutton(M, false);
      return;
    }
    if (down && t - heldSince >= AUTO_RENEW_MS) {
      rbutton(M, false);
      gapUntil = t + AUTO_GAP_MS;
      return;
    }
    if (!down) heldSince = t;
    if (!down || t - lastPress >= AUTO_PRESS_MS) {
      if (locked) {
        if (M._mu_cursor) M._mu_cursor(spotX, spotY);
      } else if (moved && M._mu_cursor) {
        M._mu_cursor(mouseX, mouseY);
      }
      moved = false;
      rbutton(M, true);
      lastPress = t;
    }
  };

  window.muToggleAutoAttack = function () {
    active = !active;
    window.muAutoAttackActive = active;
    lastPress = -Infinity;
    gapUntil = -Infinity;
    moved = mouseX >= 0; // the first press hands over the mouse position
    var M = window.Module;
    if (M && M._mu_auto_attack) M._mu_auto_attack(0); // the client's pinning mode, see above
    if (!active && M && M._mu_rbutton) rbutton(M, false);
    if (active && window.muFramePump) window.muFramePump.start();
    showState();
    window.muShowToast(active
      ? 'Auto-Attack: ON (F9). The skill goes where the mouse points; F8 locks the mouse.'
      : 'Auto-Attack: STOPPED');
  };

  // fromKey: F8, so the mouse is where the player aims (if it is on the game).
  window.muToggleMouseLock = function (fromKey) {
    locked = !locked;
    window.muMouseLocked = locked;
    var M = window.Module;
    if (locked) {
      if (fromKey && overGame && mouseX >= 0) { spotX = mouseX; spotY = mouseY; }
      else if (restX >= 0) { spotX = restX; spotY = restY; }
      else if (mouseX >= 0) { spotX = mouseX; spotY = mouseY; }
      else { spotX = 320; spotY = 240; }
      // A left button held on the game (walking) would never see its release.
      if (M && M._mu_lbutton) M._mu_lbutton(0);
      left = false;
      if (M && M._mu_cursor) M._mu_cursor(spotX, spotY);
    } else {
      moved = mouseX >= 0; // Auto's next press hands over where the mouse is now
    }
    showLock();
    window.muShowToast(locked
      ? 'Mouse locked (F8 unlocks it): the game ignores the mouse; the top bar still works.'
      : 'Mouse unlocked');
  };

  // Where the mouse is on the game, as src/client/browser/shell_login.cpp
  // note_mouse computes it: CSS pixels on the canvas over its displayed size
  // (Module._viewW/_viewH), scaled to 640x480.
  function track(ev) {
    var c = ev && ev.target;
    if (!c || c.id !== 'canvas' || typeof ev.clientX !== 'number') return;
    var r = c.getBoundingClientRect ? c.getBoundingClientRect() : { left: 0, top: 0, width: 0, height: 0 };
    var M = window.Module || {};
    var vw = (M._viewW | 0) || r.width, vh = (M._viewH | 0) || r.height;
    if (!(vw > 0 && vh > 0)) return;
    var x = Math.min(639, Math.floor(Math.max(0, ev.clientX - r.left) * 640 / vw));
    var y = Math.min(479, Math.floor(Math.max(0, ev.clientY - r.top) * 480 / vh));
    var t = now();
    if (mouseX >= 0 && t - lastMoveAt >= REST_MS) { restX = mouseX; restY = mouseY; }
    mouseX = x;
    mouseY = y;
    lastMoveAt = t;
    moved = true;
  }

  // The mouse and the left button on the game. These capture listeners on
  // document run before the client's canvas handlers (registered on the
  // canvas itself). Unlocked they only watch; locked they keep every mouse
  // event away from the game.
  var EVENTS = ['mousemove', 'mousedown', 'mouseup', 'click', 'dblclick', 'wheel', 'contextmenu', 'auxclick'];
  function onMouse(ev) {
    var onGame = !!(ev && ev.target && ev.target.id === 'canvas');
    if (ev && (ev.type === 'mousemove' || ev.type === 'mousedown')) {
      overGame = onGame;
      if (onGame && !locked) track(ev);
    }
    if (locked && onGame) {
      if (ev.stopPropagation) ev.stopPropagation();
      if (ev.type !== 'mousemove' && ev.type !== 'wheel' && ev.preventDefault) ev.preventDefault();
      return;
    }
    if (ev && ev.type === 'mousedown' && ev.button === 0 && onGame) left = true;
  }
  if (document.addEventListener) {
    for (var i = 0; i < EVENTS.length; i++) document.addEventListener(EVENTS[i], onMouse, true);
  }
  if (window.addEventListener) {
    window.addEventListener('mouseup', function (ev) {
      if (!ev || ev.button === 0) left = false;
    }, true);
    window.addEventListener('blur', function () { left = false; });

    // F9 and F8. Registered before main() adds the client's window capture
    // listener, so they run first (as the paste listener of section 7). The
    // client uses neither (F10/F11 are its 3D camera).
    window.addEventListener('keydown', function (e) {
      var f9 = e.key === 'F9' || e.keyCode === 120, f8 = e.key === 'F8' || e.keyCode === 119;
      if (!(f9 || f8) || e.ctrlKey || e.metaKey || e.altKey) return;
      var on = f9 ? active : locked;
      if (!on && !(window.muGame && window.muGame.inWorld())) return;
      e.stopImmediatePropagation();
      e.preventDefault();
      if (e.repeat) return;
      if (f9) window.muToggleAutoAttack(); else window.muToggleMouseLock(true);
    }, true);
  }
})();

// ── 4c. Command window (D) ──────────────────────────────────────────────────
// D opens a window of player commands, as other MU servers have. Picking one
// leaves it on the mouse (a tag follows the pointer); a right click on another
// player then sends it to that player. Esc or D drop it.
// - Trade, Party, Guild (ask to join that player's guild) and Guild War go to
//   the server as one plain C1 FB frame { action, index, name } (chain-XORed
//   like every C1 the client sends): the GameServer runs the same handler as
//   the client's own request (src/server/GameServer/Protocol.cpp
//   CGCommandWindowRecv). The page cannot send those requests itself: the
//   client encrypts them (C3) with a counter of its own.
// - Whisper puts the player's name in the chat's whisper box and opens the
//   chat, so the next line goes to that player.
// The player under the mouse comes from the client (window.muGame, 4b).
// D is the game's only while no text box of the client has the keyboard.
// The client has no Follow, Duel, Friend or Alliance in this version, so the
// window does not offer them.
(function () {
  if (!document.createElement) return;
  var COMMANDS = [
    { id: 'trade', label: 'Trade', action: 0 },
    { id: 'party', label: 'Party', action: 1 },
    { id: 'whisper', label: 'Whisper', action: -1 },
    { id: 'guild', label: 'Guild', action: 2, hint: 'Ask to join the guild of that player (a guild master)' },
    { id: 'war', label: 'Guild War', action: 3, hint: "Declare war on that player's guild (guild masters only)" }
  ];
  var XOR = [0xE7, 0x6D, 0x3A, 0x89, 0xBC, 0xB2, 0x9F, 0x73, 0x23, 0xA8, 0xFE, 0xB6, 0x49, 0x5D, 0x39, 0x5D,
    0x8A, 0xCB, 0x63, 0x8D, 0xEA, 0x7D, 0x2B, 0x5F, 0xC3, 0xB1, 0xE9, 0x83, 0x29, 0x51, 0xE8, 0x56];
  var box = null, tag = null, pending = null, swallowUp = false;

  // C1 FB frame, chain-XORed from byte 3 (CPacketManager::XorData undoes it).
  function frame(action, index, name) {
    var p = new Uint8Array(16);
    p[0] = 0xC1; p[1] = 16; p[2] = 0xFB; p[3] = action;
    p[4] = (index >> 8) & 255; p[5] = index & 255;
    for (var i = 0; i < 10 && i < name.length; i++) p[6 + i] = name.charCodeAt(i) & 255;
    for (var n = 3; n < p.length; n++) p[n] ^= p[n - 1] ^ XOR[n % 32];
    return p;
  }
  window.muCommandFrame = frame;

  function build() {
    box = document.createElement('div');
    box.id = 'muCommandWindow';
    box.className = 'mu-cmdwin';
    box.setAttribute('role', 'dialog');
    box.setAttribute('aria-label', 'Command Window');
    var head = document.createElement('div');
    head.className = 'mu-cmdwin-title';
    head.textContent = 'Command Window';
    var x = document.createElement('button');
    x.type = 'button';
    x.className = 'mu-cmdwin-close';
    x.title = 'Close (D or Esc)';
    x.textContent = '✕';
    x.addEventListener('click', function (e) { e.preventDefault(); close(); });
    head.appendChild(x);
    box.appendChild(head);
    COMMANDS.forEach(function (c) {
      var b = document.createElement('button');
      b.type = 'button';
      b.className = 'mu-cmdwin-btn';
      b.id = 'muCmd_' + c.id;
      b.textContent = c.label;
      b.title = (c.hint || c.label + ' with a player') + ': pick it, then right-click the player';
      b.addEventListener('click', function (e) { e.preventDefault(); pick(c); });
      box.appendChild(b);
    });
    var foot = document.createElement('div');
    foot.className = 'mu-cmdwin-foot';
    foot.textContent = 'Pick a command, then right-click a player.';
    box.appendChild(foot);
    document.body.appendChild(box);
  }

  function open() {
    if (!box) build();
    box.classList.add('open');
  }
  function close() {
    if (box) box.classList.remove('open');
  }
  function isOpen() { return !!(box && box.classList.contains('open')); }

  function setPending(c) {
    pending = c;
    if (!c) {
      if (tag) tag.classList.remove('open');
      return;
    }
    if (!tag) {
      tag = document.createElement('div');
      tag.id = 'muCommandTag';
      tag.className = 'mu-cmdwin-tag';
      document.body.appendChild(tag);
    }
    tag.textContent = c.label + ' → right-click a player';
    tag.classList.add('open');
  }

  function pick(c) {
    close();
    if (window.muMouseLocked) {
      window.muShowToast('Unlock the mouse (F8) first: the game gets no right click while it is locked.');
      return;
    }
    setPending(c);
  }

  function run(c, target) {
    if (!window.muGame.inWorld()) return;
    if (c.action < 0) {
      if (!window.muGame.setWhisperName(target.name)) return;
      if (!window.muGame.chatOpen() && window.muEnterKey) {
        window.muEnterKey(true);
        window.muEnterKey(false);
      }
      window.muShowToast('Whisper to ' + target.name + ': type the message and press Enter.');
      return;
    }
    if (!window.soloBridge || !window.soloBridge.send) return;
    window.soloBridge.send(frame(c.action, target.index, target.name));
    window.muShowToast(c.label + ': sent to ' + target.name + '.');
  }

  function onGame(ev) { return !!(ev && ev.target && ev.target.id === 'canvas'); }

  // Capture listeners on document: they run before the client's canvas
  // handlers, so the right click that sends a command never attacks.
  document.addEventListener('mousedown', function (ev) {
    if (!pending || !onGame(ev) || ev.button !== 2) return;
    ev.stopPropagation();
    if (ev.preventDefault) ev.preventDefault();
    swallowUp = true;
    var target = window.muGame && window.muGame.playerUnderMouse();
    if (!target) {
      window.muShowToast('No player there: right-click a player (Esc cancels).');
      return;
    }
    var c = pending;
    setPending(null);
    run(c, target);
  }, true);
  document.addEventListener('mouseup', function (ev) {
    if (!swallowUp || !ev || ev.button !== 2) return;
    swallowUp = false;
    if (onGame(ev)) ev.stopPropagation();
  }, true);
  document.addEventListener('mousemove', function (ev) {
    if (!pending || !tag || typeof ev.clientX !== 'number') return;
    tag.style.left = (ev.clientX + 16) + 'px';
    tag.style.top = (ev.clientY + 12) + 'px';
  }, true);

  // D and Esc. Registered before main() adds the client's window capture
  // listener, so they run first.
  window.addEventListener('keydown', function (e) {
    if (e.ctrlKey || e.metaKey || e.altKey) return;
    var t = e.target;
    if (t && t.closest && t.closest('input, textarea, select, [contenteditable]')) return;
    var isEsc = e.key === 'Escape' || e.keyCode === 27;
    if (isEsc) {
      if (!pending && !isOpen()) return;
      e.stopImmediatePropagation();
      e.preventDefault();
      setPending(null);
      close();
      return;
    }
    if (!(e.code === 'KeyD' || e.key === 'd' || e.key === 'D')) return;
    var g = window.muGame;
    if (!g || !g.inWorld() || g.typing()) return;
    e.stopImmediatePropagation();
    e.preventDefault();
    if (e.repeat) return;
    if (pending) setPending(null);
    if (isOpen()) close(); else open();
  }, true);

  window.muCommandWindow = { open: open, close: close, isOpen: isOpen, pending: function () { return pending; } };
})();

window.muToggleFullscreen = function () {
  var doc = document.documentElement;
  var isFs = !!(document.fullscreenElement || document.webkitFullscreenElement || document.mozFullScreenElement);
  if (!isFs) {
    var req = doc.requestFullscreen || doc.webkitRequestFullscreen || doc.mozRequestFullScreen || doc.msRequestFullscreen;
    if (req) req.call(doc).catch(function () {});
  } else {
    var exit = document.exitFullscreen || document.webkitExitFullscreen || document.mozCancelFullScreen || document.msExitFullscreen;
    if (exit) exit.call(document).catch(function () {});
  }
};

window.muUpdateFsIcons = function () {
  var isFs = !!(document.fullscreenElement || document.webkitFullscreenElement || document.mozFullScreenElement);
  var btn = document.getElementById('muBtnFullscreen');
  var enter = btn ? btn.querySelector('.mu-icon-fs-enter') : null;
  var exit = btn ? btn.querySelector('.mu-icon-fs-exit') : null;
  if (enter) enter.style.display = isFs ? 'none' : 'block';
  if (exit) exit.style.display = isFs ? 'block' : 'none';
  if (btn) btn.title = isFs ? 'Exit Fullscreen' : 'Toggle Fullscreen';
};

window.muUpdateRealmBadge = function (mode) {
  var lbl = document.getElementById('muRealmLabel');
  var badge = document.getElementById('muRealmBadge');
  if (!lbl || !badge) return;
  var modes = [
    { name: 'ARCADIA [EASY] (300x)', class: 'realm-easy', title: 'Server Realm: Arcadia [Easy] (300x EXP Rate, 150% Drops, Level 300 Reset)' },
    { name: 'VALHALLA [MED] (100x)', class: 'realm-medium', title: 'Server Realm: Valhalla [Medium] (100x EXP Rate, 100% Drops, Level 400 Reset)' },
    { name: 'ASGARD [HARD] (30x)', class: 'realm-hard', title: 'Server Realm: Asgard [Hard] (30x EXP Rate, 50% Drops, Level 400 Reset)' },
    { name: 'ELYSIUM [FUN] (300x)', class: 'realm-fun-easy', title: 'Server Realm: Elysium [Easy FUN] (300x EXP, Top Shop Gear, Wings & Kundun Boxes)' },
    { name: 'OLYMPUS [FUN] (100x)', class: 'realm-fun-medium', title: 'Server Realm: Olympus [Med FUN] (100x EXP, Top Shop Gear, Wings & Kundun Boxes)' },
    { name: 'ATLANTIS [FUN] (30x)', class: 'realm-fun-hard', title: 'Server Realm: Atlantis [Hard FUN] (30x EXP, Top Shop Gear, Wings & Kundun Boxes)' }
  ];
  var m = modes[mode] || modes[0];
  // Gateway started with MU_EXP_RATE (window.MU_GATEWAY.expRate): that rate
  // replaces the preset's in the badge and in this realm's Info card.
  var g = window.MU_GATEWAY;
  var rate = g && (g.expRate | 0) > 0 && (g.difficulty | 0) === mode ? (g.expRate | 0) : 0;
  lbl.textContent = rate ? m.name.replace(/\(\d+x\)$/, '(' + rate + 'x)') : m.name;
  badge.className = 'mu-realm-badge ' + m.class;
  badge.title = rate ? m.title.replace(/\d+x EXP/, rate + 'x EXP') : m.title;
  var card = rate && document.querySelector ? document.querySelector('.mu-realm-card.' + m.class + ' .mu-realm-rate') : null;
  if (card) card.textContent = card.textContent.replace(/^\d+x EXP/, rate + 'x EXP');
};

window.muOpenInfoModal = function () {
  var build = document.getElementById('muBuildVersion');
  if (build) build.textContent = '(' + BUILD_VERSION + ')';
  var modal = document.getElementById('muInfoModal');
  if (!modal) return;
  modal.classList.add('open');
  modal.setAttribute('aria-hidden', 'false');
};

window.muCloseInfoModal = function () {
  var modal = document.getElementById('muInfoModal');
  if (!modal) return;
  modal.classList.remove('open');
  modal.setAttribute('aria-hidden', 'true');
};

window.muApplyTitleParam = function () {
  try {
    var params = new URLSearchParams(window.location.search);
    var generalTitle = (params.get('title') || '').trim();
    var htmlTitle = (params.get('html_title') || params.get('htmltitle') || params.get('html-title') || params.get('html title') || params.get('htmlTitle') || generalTitle).trim();
    var preloaderTitle = (params.get('preloader') || params.get('preloader_title') || params.get('preloadertitle') || params.get('preloader-title') || generalTitle).trim();
    var brandTitle = (params.get('brand') || params.get('brand_title') || params.get('brandTitle') || generalTitle).trim();

    if (htmlTitle) {
      document.title = htmlTitle;
    }
    if (preloaderTitle) {
      var pEls = document.querySelectorAll('.mu-preloader-title, #mu-preloader-title');
      for (var i = 0; i < pEls.length; i++) {
        pEls[i].textContent = preloaderTitle;
      }
    }
    if (brandTitle) {
      var bEls = document.querySelectorAll('.mu-brand-title, #mu-brand-title');
      for (var j = 0; j < bEls.length; j++) {
        bEls[j].textContent = brandTitle;
      }
    }
  } catch (e) {
    console.error('Failed to apply title params:', e);
  }
};

window.muInstallTopBar = function () {
  window.muApplyTitleParam();
  if (window._muTopBarInstalled) return;
  window._muTopBarInstalled = true;

  var btnSave = document.getElementById('muBtnSave');
  var btnImport = document.getElementById('muBtnImport');
  var fileInput = document.getElementById('muSaveFileInput');
  var btnExport = document.getElementById('muBtnExport');
  var btnAuto = document.getElementById('muBtnAutoAttack');
  var btnInfo = document.getElementById('muBtnInfo');
  var btnFs = document.getElementById('muBtnFullscreen');
  var modal = document.getElementById('muInfoModal');
  var closeBtn = document.getElementById('muModalCloseBtn');
  var closeFootBtn = document.getElementById('muModalCloseFooter');
  var backdrop = document.getElementById('muModalBackdrop');

  if (btnSave) {
    btnSave.addEventListener('click', function (e) {
      e.preventDefault();
      window.soloSaveGameNow();
    });
  }

  if (btnImport && fileInput) {
    btnImport.addEventListener('click', function (e) {
      e.preventDefault();
      fileInput.value = '';
      fileInput.click();
    });
    fileInput.addEventListener('change', function () {
      if (fileInput.files && fileInput.files[0]) {
        window.soloImportSave(fileInput.files[0]);
      }
    });
  }

  if (btnExport) {
    btnExport.addEventListener('click', function (e) {
      e.preventDefault();
      window.soloExportSave();
    });
  }

  if (btnAuto) {
    btnAuto.addEventListener('click', function (e) {
      e.preventDefault();
      window.muToggleAutoAttack();
    });
  }

  var btnLock = document.getElementById('muBtnMouseLock');
  if (btnLock) {
    btnLock.addEventListener('click', function (e) {
      e.preventDefault();
      window.muToggleMouseLock(false);
    });
  }

  if (btnInfo) {
    btnInfo.addEventListener('click', function (e) {
      e.preventDefault();
      window.muOpenInfoModal();
    });
  }

  if (closeBtn) closeBtn.addEventListener('click', window.muCloseInfoModal);
  if (closeFootBtn) closeFootBtn.addEventListener('click', window.muCloseInfoModal);
  if (backdrop) backdrop.addEventListener('click', window.muCloseInfoModal);

  // Tab switching inside modal
  if (modal) {
    var tabBtns = modal.querySelectorAll('.mu-tab-btn');
    tabBtns.forEach(function (tabBtn) {
      tabBtn.addEventListener('click', function () {
        var targetId = tabBtn.getAttribute('data-tab');
        if (!targetId) return;
        tabBtns.forEach(function (b) { b.classList.remove('active'); });
        tabBtn.classList.add('active');
        var panes = modal.querySelectorAll('.mu-tab-pane');
        panes.forEach(function (pane) {
          pane.classList.toggle('active', pane.id === targetId);
        });
      });
    });
  }

  // Close modal on Escape key
  window.addEventListener('keydown', function (e) {
    if (e.key === 'Escape' || e.keyCode === 27) {
      if (modal && modal.classList.contains('open')) {
        e.preventDefault();
        e.stopPropagation();
        window.muCloseInfoModal();
      }
    }
  }, true);

  if (btnFs) {
    btnFs.addEventListener('click', function (e) {
      e.preventDefault();
      window.muToggleFullscreen();
    });
  }

  document.addEventListener('fullscreenchange', window.muUpdateFsIcons);
  document.addEventListener('webkitfullscreenchange', window.muUpdateFsIcons);

  var r = (window.soloBridge && window.soloBridge.getRealm) ? window.soloBridge.getRealm() : 0;
  window.muUpdateRealmBadge(r);
};

if (document.readyState === 'loading') {
  document.addEventListener('DOMContentLoaded', function () {
    if (window.muInstallTopBar) window.muInstallTopBar();
  });
} else {
  if (window.muInstallTopBar) window.muInstallTopBar();
}

// ── 5. DOM & Runtime Logging ───────────────────────────────────────────────

var statusElement = document.getElementById('status');
var canvasElement = document.getElementById('canvas');
if (canvasElement) {
  canvasElement.addEventListener('contextmenu', function (ev) { ev.preventDefault(); });
}
var logElement = document.getElementById('log');

window.onerror = function (msg, src, line, col, err) {
  if (logElement) {
    logElement.textContent += 'ONERR ' + msg + '\n' + (err && err.stack ? err.stack : '') + '\n';
  }
  var mErr = document.getElementById('muStatusMsg');
  if (mErr) {
    mErr.style.color = '#ef4444';
    mErr.textContent = 'Loading error. Please refresh the page.';
  }
};

// ── 5b. Font Size For The Screen ────────────────────────────────────────────
//
// The client renders at full screen resolution, but its font is a fixed pixel
// size from /config.ini [Font] (FontHeight=16, FontQuality=3 = crisp 1-bit
// glyphs with GL_NEAREST): tiny on large or high-DPI screens. Before main()
// reads the file (onRuntimeInitialized), scale FontHeight to the canvas height
// in device pixels (or use the size saved from Options > Font) and turn on
// antialiasing. The client caps the height at 25 (UserSettings.cpp).

var MU_FONT_KEY = 'muFontHeight';
var MU_FONT_MAX = 25;

function muFontSection(lines) {
  var start = -1, end = lines.length;
  for (var i = 0; i < lines.length; i++) {
    var m = /^\s*\[([^\]]*)\]/.exec(lines[i]);
    if (!m) continue;
    if (start >= 0) { end = i; break; }
    if (m[1].trim().toLowerCase() === 'font') start = i;
  }
  return { start: start, end: end };
}

function muFontKeyLine(lines, sec, key) {
  var re = new RegExp('^\\s*' + key + '\\s*=', 'i');
  for (var i = sec.start + 1; i < sec.end; i++) if (re.test(lines[i])) return i;
  return -1;
}

function muSavedFontHeight() {
  try {
    var raw = window.localStorage ? window.localStorage.getItem(MU_FONT_KEY) : null;
    var n = raw == null ? NaN : Number(raw);
    return (Number.isInteger(n) && n >= 1 && n <= MU_FONT_MAX) ? n : 0;
  } catch (e) {
    return 0;
  }
}

// FontHeight from /config.ini [Font], or 0 when the file, section or key is missing.
function muReadFontHeight() {
  var text = FS.readFile('/config.ini', { encoding: 'utf8' });
  var lines = text.split('\n');
  var sec = muFontSection(lines);
  if (sec.start < 0) return 0;
  var at = muFontKeyLine(lines, sec, 'FontHeight');
  if (at < 0) return 0;
  var n = parseInt(lines[at].split('=')[1], 10);
  return (n >= 1 && n <= MU_FONT_MAX) ? n : 0;
}

// The client writes Options > Font changes to /config.ini (CUserSettings::SetFont),
// but the Emscripten FS is rebuilt from the data package on every load. Keep the
// height the player picked in localStorage; only a change from what muTuneFont
// wrote counts, so the automatic size keeps following the screen.
function muSaveFontHeight() {
  try {
    if (typeof FS === 'undefined' || !FS.readFile) return;
    var h = muReadFontHeight();
    if (!h) {
      // Options > Font > Reset deletes [Font]: back to the automatic size.
      if (window._muFontHeightWritten) window.localStorage.removeItem(MU_FONT_KEY);
      return;
    }
    if (h !== window._muFontHeightWritten) {
      window.localStorage.setItem(MU_FONT_KEY, String(h));
      window._muFontHeightWritten = h;
    }
  } catch (e) {
    console.warn('Font size not saved:', e);
  }
}

window.muTuneFont = function () {
  try {
    if (typeof FS === 'undefined' || !FS.readFile || !FS.writeFile) return;
    var height = muSavedFontHeight();
    if (!height) {
      var bar = document.getElementById('muTopBar');
      var barH = bar ? (bar.offsetHeight || 0) : 0;
      var canvasPx = (window.innerHeight - barH) * (window.devicePixelRatio || 1);
      height = Math.max(16, Math.min(MU_FONT_MAX, Math.round(canvasPx / 48)));
      if (!isFinite(height)) height = 16;
    }

    var text = FS.readFile('/config.ini', { encoding: 'utf8' });
    var eol = text.indexOf('\r\n') >= 0 ? '\r\n' : '\n';
    var lines = text.split(/\r?\n/);
    var sec = muFontSection(lines);
    if (sec.start < 0) {
      // No [Font] means the binary's font (Arial); keep that face.
      if (lines.length && lines[lines.length - 1] === '') lines.pop();
      lines.push('[Font]', 'FontName=Arial', '');
      sec = { start: lines.length - 3, end: lines.length - 1 };
    }
    var values = { FontHeight: height, FontQuality: 4 }; // 4 = ANTIALIASED_QUALITY
    Object.keys(values).forEach(function (key) {
      var at = muFontKeyLine(lines, sec, key);
      var line = key + '=' + values[key];
      if (at >= 0) {
        lines[at] = line;
      } else {
        // After the section's last entry, so trailing blank lines stay after it.
        var pos = sec.end;
        while (pos > sec.start + 1 && lines[pos - 1].trim() === '') pos--;
        lines.splice(pos, 0, line);
        sec.end++;
      }
    });
    FS.writeFile('/config.ini', lines.join(eol));
    window._muFontHeightWritten = height;

    if (!window._muFontSaveInstalled) {
      window._muFontSaveInstalled = true;
      window.addEventListener('pagehide', muSaveFontHeight);
      document.addEventListener('visibilitychange', function () {
        if (document.visibilityState === 'hidden') muSaveFontHeight();
      });
    }
  } catch (e) {
    console.warn('Font size not tuned:', e);
  }
};

// ── 6. Emscripten Module Configuration ──────────────────────────────────────

var Module = {
  HEAPU8: null,
  print: function () {
    console.log(Array.prototype.slice.call(arguments).join(' '));
  },
  printErr: function () {
    var text = Array.prototype.slice.call(arguments).join(' ');
    console.error(text);
    if (logElement) {
      var lines = logElement.textContent ? logElement.textContent.split('\n') : [];
      lines.push(text);
      if (lines.length > 40) lines = lines.slice(lines.length - 40);
      logElement.textContent = lines.join('\n');
    }
  },
  canvas: canvasElement,
  onRuntimeInitialized: function () {
    // First: main() reads /config.ini right after this hook returns.
    if (window.muTuneFont) window.muTuneFont();
    if (window.finishPreloader) window.finishPreloader();
    if (window.soloBridge && window.soloBridge.flushQueue) window.soloBridge.flushQueue();
    if (window.muInstallTopBar) window.muInstallTopBar();
    if (window.muInstallKeys) window.muInstallKeys();
    if (window.muInstallTouch) window.muInstallTouch();
    if (window.muInstallPad) window.muInstallPad();
    if (window.muInstallAudio) window.muInstallAudio();
    if (window.muEnsureOfflinePack) window.muEnsureOfflinePack();
  },
  setStatus: function (text) {
    if (statusElement) statusElement.textContent = text;
    if (!text) {
      if (window.finishPreloader) window.finishPreloader();
      return;
    }
    var m = text.match(/([^(]+)\((\d+(\.\d+)?)\/(\d+)\)/);
    if (m) {
      var current = parseInt(m[2]);
      var total = parseInt(m[4]);
      if (total > 0 && current > total) {
        total = current;
      }
      var pct = total > 0 ? Math.min(100, Math.round((current / total) * 100)) : 0;
      var curMb = (current / (1024 * 1024)).toFixed(1);
      var totMb = (total / (1024 * 1024)).toFixed(1);
      if (window.setPreloaderProgress) {
        window.setPreloaderProgress(pct, "Downloading game assets...", curMb + " / " + totMb + " MB (" + pct + "%)");
      }
    } else if (text.indexOf('Preparing') !== -1) {
      if (window.setPreloaderProgress) {
        window.setPreloaderProgress(92, "Compiling WebAssembly engine...", "92%");
      }
    } else if (text.indexOf('Running') !== -1) {
      if (window.finishPreloader) window.finishPreloader();
    } else {
      if (window.setPreloaderProgress) {
        window.setPreloaderProgress(50, text, "");
      }
    }
  },
  locateFile: function (path) {
    if (path === 'shell_login.data' && window.muAssetUrl) return window.muAssetUrl; // gateway CDN copy (section 4w)
    return path + `?t=${BUILD_VERSION}`;
  },
  preRun: [function () {
    var orig = FS.lookupPath;
    function child(node, name) {
      if (!node || !node.contents) return null;
      if (node.contents[name]) return { name: name, node: node.contents[name] };
      var want = name.toLowerCase();
      for (var k in node.contents) {
        if (k.toLowerCase() === want) return { name: k, node: node.contents[k] };
      }
      return null;
    }
    FS.lookupPath = function (path, opts) {
      if (typeof path === 'string') path = path.split('\\').join('/');
      var exact;
      try {
        exact = orig(path, opts);
      } catch (err) {
        if (!err || err.errno !== 44) throw err;
        exact = null;
      }
      if (exact && exact.node) return exact;
      var abs = PATH.isAbs(path) ? path : (FS.cwd() + '/' + path);
      var parts = abs.split('/').filter(function (p) { return p && p !== '.'; });
      var node = FS.root;
      var built = [];
      for (var i = 0; i < parts.length; i++) {
        if (parts[i] === '..') {
          built.pop();
          node = (node && node.parent) || FS.root;
          continue;
        }
        var hit = child(node, parts[i]);
        if (!hit) {
          if (exact) return exact;
          throw new FS.ErrnoError(44);
        }
        built.push(hit.name);
        node = hit.node;
        if (node && node.mounted && node.mounted.root && i !== parts.length - 1)
          node = node.mounted.root;
      }
      return orig('/' + built.join('/'), opts);
    };
  }]
};
// Gateway mode (section 4w): postRun runs right after main() filled the realm table.
if (window.muKeepServerRealm) Module.postRun = [window.muKeepServerRealm];
window.Module = Module;

// ── 7. Clipboard paste into the client's text boxes (both modes) ────────────
// The client's keydown handler (shell_login.cpp on_key) turns Ctrl+V into a
// plain 'v' WM_CHAR and calls preventDefault, so the browser never fires
// 'paste'. Keep Ctrl/Cmd+V away from it (this listener is registered before
// main() adds its own window capture listener, so it runs first), then feed
// the pasted text through _mu_key, the same WM_CHAR path the touch keyboard
// uses. The client drops characters when no text box is active and clamps
// each box to its own length, so nothing here needs to know the focus.
// shortcut: Safari may not fire 'paste' while no editable element has the
// focus (the canvas has it), so Ctrl/Cmd+V there does nothing; upgrade: focus
// a hidden <textarea> on Ctrl/Cmd+V and read its value on 'input'.
window.muPasteText = function (text) {
  var M = window.Module;
  if (!M || !M._mu_key || typeof text !== 'string') return 0;
  if (text.normalize) text = text.normalize('NFC');
  // Enter would submit the login or send/close the chat, Tab moves the field.
  text = text.replace(/[\r\n\t\v\f\u0085\u2028\u2029]+/g, ' ').trim();
  var sent = 0;
  for (var i = 0; i < text.length && sent < 255; i++) {
    var c = text.charCodeAt(i);
    // The client takes single-byte Latin-1: 0x20..0x7E and 0xA0..0xFF.
    if ((c >= 0x20 && c < 0x7F) || (c >= 0xA0 && c <= 0xFF)) {
      M._mu_key(1, -1, c); // vk -1: no GetAsyncKeyState latch, only WM_CHAR
      sent++;
    }
  }
  return sent;
};

window.addEventListener('keydown', function (e) {
  if (!(e.ctrlKey || e.metaKey) || e.altKey) return;
  var k = e.key || '';
  if (k !== 'v' && k !== 'V' && !(e.code === 'KeyV' && !/^[a-z]$/i.test(k))) return;
  e.stopImmediatePropagation(); // no 'v' typed, no preventDefault: 'paste' follows
}, true);

document.addEventListener('paste', function (e) {
  var t = e.target;
  if (t && t.closest && t.closest('input, textarea, [contenteditable]')) return;
  var text = e.clipboardData ? e.clipboardData.getData('text/plain') : '';
  if (!text) return;
  e.preventDefault();
  window.muPasteText(text);
});

// ── 8. Browser shortcuts ────────────────────────────────────────────────────
// The client's keydown handler (shell_login.cpp on_key) calls preventDefault
// on every key, so Cmd+Shift+R, Cmd+R, Cmd+T, Cmd+W, Cmd+L... did nothing while
// the game had the focus. The game binds no Cmd/Meta combination: give every
// one back to the browser, plus Ctrl+Shift+R and Ctrl+F5 (hard reload on
// Windows and Linux). Registered before main(), like the paste listener.
window.addEventListener('keydown', function (e) {
  var k = (e.key || '').toLowerCase();
  if (e.metaKey ||
      (e.ctrlKey && e.shiftKey && (k === 'r' || e.code === 'KeyR')) ||
      (e.ctrlKey && k === 'f5')) {
    e.stopImmediatePropagation(); // no preventDefault: the browser acts
  }
}, true);

// ── 9. Frame cap and Enter delivery ─────────────────────────────────────────
// The client draws one frame per requestAnimationFrame (main loop fps 0).
// Game logic runs in fixed 40 ms steps, but some effects advance once per drawn
// frame: wing flaps and blinking notices.
// On a 120 Hz screen (ProMotion, gaming monitors) they run twice as fast as on
// a 60 Hz one. Hand the page at most `cap` frames a second, averaged, whatever
// the screen. ?fps=N (20-240) changes the cap and is remembered; ?fps=0
// removes it.
//
// Enter: WndProc sets the "Enter" flag (DAT_055ca038) when the key arrives,
// UI_InGameMenu reads it inside a 40 ms logic step, and Scene_Dispatch clears
// it at the end of every drawn frame. A frame without a logic step (most of
// them above 25 fps) drops it: the Zen box of the vault and the trade read the
// amount, empty the field and ask again. So the page holds Enter back, draws
// one frame at least ENTER_GAP ms after the previous one (the frame limiter
// adds that gap to the logic budget, so the next frame runs a step), and only
// then hands Enter to the client, right before that next frame.
(function () {
  var raf = window.requestAnimationFrame;
  var caf = window.cancelAnimationFrame;
  if (typeof raf !== 'function') return;
  var cap = 60;
  try {
    var q = new URLSearchParams(location.search || '').get('fps');
    if (q !== null && /^\d{1,3}$/.test(q)) localStorage.setItem('muMaxFps', q);
    var saved = localStorage.getItem('muMaxFps');
    if (saved !== null && /^\d{1,3}$/.test(saved)) cap = +saved;
  } catch (e) {}
  if (cap !== 0) cap = Math.max(20, Math.min(240, cap));
  var interval = cap ? 1000 / cap : 0;
  // Frames a bit early still count (timestamp jitter); a whole 120/144 Hz
  // refresh early (7-8 ms) does not.
  var slack = Math.min(2.5, interval / 4);
  // Over 40 ms with room for the time spent inside each frame.
  var ENTER_GAP = 52;
  var due = 0, frameT = NaN, frameOpen = true, lastOpenT = -Infinity;
  // Enter: 0 idle, 1 waiting for the long frame, 2 hand it over before the
  // next frame, 3 handed over: release it before the one after if it is up.
  var enterStage = 0, enterQueued = 0, enterHeld = false;

  function key(down) {
    var M = window.Module;
    if (M && M._mu_key) M._mu_key(down ? 1 : 0, 13, down ? 13 : 0);
  }

  // Every callback of one refresh gets the same timestamp, so they all get the
  // same answer: the game and the gamepad poll stay in step.
  // Diagnostics for the ?stats=1 panel (section 10).
  var stats = window.muFrameStats = {
    refreshes: 0, frames: 0, busyMs: 0, worstMs: 0, worstGapMs: 0, cap: cap,
  };
  var lastDrawnT = NaN;
  var now = (typeof performance !== 'undefined' && performance.now)
    ? function () { return performance.now(); } : function () { return Date.now(); };

  function open(t) {
    if (t === frameT) return frameOpen;
    frameT = t;
    stats.refreshes++;
    var ok = true;
    if (cap) {
      if (t - due > interval) due = t; // first frame, or back from a stall
      ok = t >= due - slack;
    }
    if (ok && enterStage === 1 && t - lastOpenT < ENTER_GAP) ok = false;
    frameOpen = ok;
    if (!ok) return false;
    if (cap) due += interval;
    lastOpenT = t;
    stats.frames++;
    if (t - lastDrawnT > stats.worstGapMs) stats.worstGapMs = t - lastDrawnT;
    lastDrawnT = t;
    if (enterStage === 3) {
      if (!enterHeld) key(false);
      enterStage = enterQueued ? 1 : 0;
    } else if (enterStage === 2) {
      enterQueued--;
      key(true);
      enterStage = 3;
    } else if (enterStage === 1) {
      enterStage = 2;
    }
    return true;
  }

  var nextId = 0;
  var live = {};            // id -> { raw: the browser's request id, step }
  var lastRafT = -Infinity; // when the browser last ran a frame callback
  window.requestAnimationFrame = function (cb) {
    var id = ++nextId;
    function step(t) {
      if (!(id in live)) return;
      if (!open(t)) { live[id].raw = raf.call(window, fromRaf); return; }
      delete live[id];
      // Section 4b: Auto presses the right button right before the frame.
      if (window.muBeforeFrame) window.muBeforeFrame(t);
      var t0 = now();
      cb(t);
      var spent = now() - t0;
      stats.busyMs += spent;
      if (spent > stats.worstMs) stats.worstMs = spent;
    }
    function fromRaf(t) { lastRafT = now(); step(t); }
    live[id] = { raw: raf.call(window, fromRaf), step: step };
    return id;
  };
  window.cancelAnimationFrame = function (id) {
    if (!(id in live)) return;
    if (typeof caf === 'function') caf.call(window, live[id].raw);
    delete live[id];
  };
  if (cap) window.muFrameCap = cap;

  // A hidden tab, a minimised window or one covered by another app gets no
  // frames, so the client stops and Auto stops attacking. While
  // window.muKeepRunning() is true (Auto on), a timer runs the waiting frame
  // every PUMP_MS once the browser has not run one for STALL_MS. The timer
  // lives in a worker: the page's own timers are slowed to one a second (or
  // less) in a hidden tab, a worker's are not. Without workers, a page timer.
  var PUMP_MS = 50, STALL_MS = 250, pump = null;
  function pumpTick() {
    if (!(window.muKeepRunning && window.muKeepRunning())) { stopPump(); return; }
    var t = now();
    if (t - lastRafT < STALL_MS) return;
    var ids = Object.keys(live);
    for (var i = 0; i < ids.length; i++) {
      var f = live[ids[i]];
      if (!f) continue;
      if (typeof caf === 'function') caf.call(window, f.raw);
      f.step(t);
    }
  }
  function stopPump() {
    if (pump) pump.stop();
    pump = null;
  }
  window.muFramePump = {
    start: function () {
      if (pump) return;
      try {
        var src = 'setInterval(function () { postMessage(0); }, ' + PUMP_MS + ');';
        var url = window.URL.createObjectURL(new Blob([src], { type: 'text/javascript' }));
        var w = new Worker(url);
        w.onmessage = pumpTick;
        pump = { stop: function () { w.terminate(); window.URL.revokeObjectURL(url); } };
      } catch (e) {
        var timer = setInterval(pumpTick, PUMP_MS);
        pump = { stop: function () { clearInterval(timer); } };
      }
    },
    running: function () { return !!pump; },
  };

  // Enter from the keyboard, the touch keyboard or the gamepad.
  window.muEnterKey = function (down) {
    if (down) {
      enterHeld = true;
      enterQueued++;
      if (enterStage === 0) enterStage = 1;
    } else {
      enterHeld = false;
      if (enterStage === 0) key(false);
    }
  };

  function isEnter(e) {
    return e.key === 'Enter' || e.code === 'Enter' || e.code === 'NumpadEnter' || e.keyCode === 13;
  }
  function forGame(e) {
    var M = window.Module;
    if (!M || !M._mu_key) return false;
    var t = e.target;
    return !(t && t.closest && t.closest('input, textarea, select, button, a, [contenteditable]'));
  }
  window.addEventListener('keydown', function (e) {
    if (!isEnter(e) || e.ctrlKey || e.metaKey || e.altKey || !forGame(e)) return;
    e.stopImmediatePropagation();
    e.preventDefault();
    if (!e.repeat) window.muEnterKey(true);
  }, true);
  window.addEventListener('keyup', function (e) {
    if (isEnter(e)) enterHeld = false; // the client's own keyup clears its latch
  }, true);
})();

// ── 10. Performance panel (Stats button, ?stats=1) ──────────────────────────
// Shows where frame time goes, to tell a slow client from a slow server:
// drawn frames per second and the screen's refresh rate, time spent inside
// the game's frame (average and worst), the longest gap between two frames,
// canvas size and the round trip to the server. The Stats button in the top
// bar turns it on and off; ?stats=1 / ?stats=0 do the same. Remembered.
(function () {
  if (!document.createElement) return;
  var on = false;
  try {
    var q = new URLSearchParams(location.search || '').get('stats');
    if (q === '1' || q === '0') localStorage.setItem('muStats', q);
    on = localStorage.getItem('muStats') === '1';
  } catch (e) {}

  var clock = (typeof performance !== 'undefined' && performance.now)
    ? function () { return performance.now(); } : function () { return Date.now(); };
  var box = null;
  var pingMs = null;
  var timers = null;
  var last = null;

  function ping() {
    if (typeof fetch !== 'function') return;
    var t0 = clock();
    fetch('/healthz', { cache: 'no-store' }).then(function () {
      pingMs = Math.round(clock() - t0);
    }, function () { pingMs = null; });
  }

  function snapshot() {
    var st = window.muFrameStats || { refreshes: 0, frames: 0, busyMs: 0 };
    return { refreshes: st.refreshes, frames: st.frames, busyMs: st.busyMs, at: clock() };
  }

  function render() {
    var st = window.muFrameStats;
    if (!st || !timers) return;
    if (!box) {
      box = document.createElement('div');
      box.id = 'muStats';
      box.style.cssText = 'position:fixed;left:6px;bottom:6px;z-index:9999;padding:4px 8px;' +
        'font:12px/1.4 monospace;color:#eee;background:rgba(0,0,0,.65);border-radius:4px;' +
        'pointer-events:none;white-space:pre';
      document.body.appendChild(box);
    }
    var now = clock();
    var secs = Math.max(0.001, (now - last.at) / 1000);
    var frames = st.frames - last.frames;
    var fps = frames / secs;
    var hz = (st.refreshes - last.refreshes) / secs;
    var busy = frames ? (st.busyMs - last.busyMs) / frames : 0;
    var c = document.getElementById('canvas');
    var dpr = window.devicePixelRatio || 1;
    box.textContent =
      'fps ' + fps.toFixed(0) + ' (screen ' + hz.toFixed(0) + ' Hz, cap ' + (st.cap || 'off') + ')\n' +
      'frame ' + busy.toFixed(1) + ' ms avg, ' + st.worstMs.toFixed(0) + ' ms worst, ' +
      'longest gap ' + (isFinite(st.worstGapMs) ? st.worstGapMs.toFixed(0) : '-') + ' ms\n' +
      'canvas ' + (c ? c.width + 'x' + c.height : '-') + ' @' + dpr.toFixed(2) + 'x\n' +
      'ping ' + (pingMs === null ? '-' : pingMs + ' ms');
    last = { refreshes: st.refreshes, frames: st.frames, busyMs: st.busyMs, at: now };
    st.worstMs = 0;
    st.worstGapMs = 0;
  }

  function start() {
    if (timers) return;
    last = snapshot();
    if (window.muFrameStats) { window.muFrameStats.worstMs = 0; window.muFrameStats.worstGapMs = 0; }
    timers = [setInterval(render, 1000), setInterval(ping, 5000)];
    ping();
  }

  function stop() {
    if (!timers) return;
    clearInterval(timers[0]);
    clearInterval(timers[1]);
    timers = null;
    if (box && box.parentNode) box.parentNode.removeChild(box);
    box = null;
  }

  function showButton() {
    var btn = document.getElementById('muBtnStats');
    if (!btn) return;
    if (btn.classList) btn.classList.toggle('active', on);
    if (btn.setAttribute) btn.setAttribute('aria-pressed', on ? 'true' : 'false');
    btn.title = on ? 'Hide the performance panel' : 'Show the performance panel: fps, frame time, ping';
  }

  window.muToggleStats = function () {
    on = !on;
    try { localStorage.setItem('muStats', on ? '1' : '0'); } catch (e) {}
    if (on) start(); else stop();
    showButton();
  };

  function install() {
    var btn = document.getElementById('muBtnStats');
    if (btn && !btn._muStats) {
      btn._muStats = true;
      btn.addEventListener('click', function (e) {
        e.preventDefault();
        window.muToggleStats();
      });
    }
    showButton();
  }

  if (on) start();
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', install);
  else install();
})();
