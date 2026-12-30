// Floating controls follow the shared Android/iOS session interaction.
(function () {
  const control = window.CrossDeskControl;
  const session = window.CrossDeskSession;
  const byId = (id) => document.getElementById(id);
  const orb = byId("panel-collapsed-bar");
  const panel = byId("connected-panel");
  const mouse = byId("virtual-mouse");
  const grip = byId("virtual-mouse-grip");
  const keyboard = byId("virtual-keyboard");
  const shield = byId("session-menu-shield");
  if (!orb || !panel || !shield || !control || !session) return;
  const clamp = (n, min, max) => Math.max(min, Math.min(n, Math.max(min, max)));
  const pageTitles = { main: "远程控制", video: "画面设置", network: "网络状态", mapping: "按键映射",
    display: "显示器", files: "文件传输", clipboard: "剪贴板", disconnect: "断开连接" };

  function readMousePreference(name, fallback) {
    try {
      const value = window.localStorage.getItem("crossdesk." + name);
      if (value === "true" || value === "false") return value === "true";
    } catch (_) { /* Storage may be disabled. */ }
    return fallback;
  }

  function saveMousePreference(name, value) {
    try {
      window.localStorage.setItem("crossdesk." + name, String(value));
    } catch (_) { /* Keep the preference in memory for this page. */ }
  }

  const localMac = /Mac|iPhone|iPad/.test(navigator.platform);
  const sources = new Map(), targets = new Map([[91, "Win"], [17, "Ctrl"], [18, "Alt"], [16, "Shift"]]);
  for (const [code, key] of control.keyboardCodes) {
    const side = /^(Control|Alt|Shift|Meta)(Left|Right)$/.exec(code);
    if (side) {
      const name = { Control: localMac ? "Control" : "Ctrl", Alt: localMac ? "Option" : "Alt",
        Meta: localMac ? "Command" : "Win", Shift: "Shift" }[side[1]];
      sources.set(key, (side[2] === "Left" ? "左 " : "右 ") + name);
    } else {
      const label = code.replace(/^(Key|Digit|Arrow)/, "").replace("Numpad", "Num")
        .replace(/^(Caps|Num|Scroll|Page|Print)([A-Z])/, "$1 $2").replace("Escape", "Esc");
      sources.set(key, label);
      targets.set(key, label);
    }
  }

  function readMapping(name) {
    try {
      const values = JSON.parse(window.localStorage.getItem(name));
      if (!Array.isArray(values)) return [];
      const used = new Set();
      return values.slice(0, 64).filter(rule => {
        if (!sources.has(rule?.source) || !targets.has(rule.target) ||
            typeof rule.enabled !== "boolean" || used.has(rule.source)) return false;
        used.add(rule.source);
        return true;
      });
    } catch (_) { return []; }
  }

  class SessionControls {
    constructor() {
      this.active = false;
      this.connected = false;
      this.videoReady = false;
      this.page = "main";
      this.orbPosition = null;
      this.keyboardPosition = null;
      this.mouseVisible = readMousePreference("virtualMouseVisible", true);
      control.virtualMouse.fixedPointer = readMousePreference("fixedMousePointer", false);
      this.drag = null;
      this.suppressClick = false;
      this.fileRows = new Map();
      this.bindEvents();
      this.renderSettings(null);
      this.renderResolutions(null);
      this.setConnected(false);
      this.renderFiles(window.CrossDeskFiles);
      this.renderClipboard(window.CrossDeskClipboard);
    }

    // Fixed overlays use the visual viewport so browser chrome, zoom and safe
    // areas cannot leave their close buttons outside the usable screen.
    bounds() {
      const viewport = window.visualViewport;
      const style = getComputedStyle(byId("connected-overlay"));
      const inset = (side) => parseFloat(style.getPropertyValue(`--safe-${side}`)) || 0;
      const left = (viewport?.offsetLeft || 0) + inset("left") + 8;
      const top = (viewport?.offsetTop || 0) + inset("top") + 8;
      return { left, top,
        right: (viewport?.offsetLeft || 0) + (viewport?.width || innerWidth) - inset("right") - 8,
        bottom: (viewport?.offsetTop || 0) + (viewport?.height || innerHeight) - inset("bottom") - 8 };
    }

    place(element, x, y, bounds = this.bounds()) {
      const position = { x: clamp(x, bounds.left, bounds.right - element.offsetWidth),
        y: clamp(y, bounds.top, bounds.bottom - element.offsetHeight) };
      Object.assign(element.style, { left: `${position.x}px`, top: `${position.y}px`,
        right: "auto", bottom: "auto", transform: "none" });
      return position;
    }

    layout() {
      if (!this.active) return;
      const b = this.bounds(), width = b.right - b.left, height = b.bottom - b.top;
      const pos = this.orbPosition || { x: b.right - 58, y: b.top + 9 };
      this.orbPosition = this.place(orb, pos.x, pos.y, b);
      const rect = orb.getBoundingClientRect();
      const landscape = height < 400 && width >= 400;
      panel.classList.toggle("session-landscape", landscape);
      panel.style.width = `${Math.min(width, landscape ? 380 : Math.max(280, Math.min(340, width - 144)))}px`;
      panel.style.maxHeight = `${height}px`;
      if (!panel.hidden) {
        const leftSide = rect.left + rect.width / 2 > (b.left + b.right) / 2;
        this.place(panel, leftSide ? rect.left - panel.offsetWidth - 12 : rect.right + 12,
          rect.top + rect.height / 2 - panel.offsetHeight / 2, b);
      }
      keyboard.style.width = `${Math.min(800, width)}px`;
      keyboard.style.maxHeight = `${height}px`;
      keyboard.style.setProperty("--keyboard-height", `${height}px`);
      if (keyboard.style.display !== "none") {
        const kp = this.keyboardPosition || { x: b.left + (width - keyboard.offsetWidth) / 2,
          y: b.bottom - keyboard.offsetHeight };
        this.keyboardPosition = this.place(keyboard, kp.x, kp.y, b);
      }
      const videoLandscape = control.elements.videoContainer.clientWidth > control.elements.videoContainer.clientHeight;
      if (videoLandscape && this.wasLandscape === false && control.virtualMouse.fixedPointer && control.state.currentScale === 1) {
        control.resetZoom();
      }
      this.wasLandscape = videoLandscape;
      control.constrainViewport();
      control.ensureVideoRect();
      control.virtualMouse.layout(mouse.style.display === "none" ? null : b);
    }

    start(server, remoteId) {
      const url = new URL(server);
      this.devicePreference = JSON.stringify([url.origin, url.pathname, remoteId]);
      this.mappingKey = "crossdesk.keyboardMapping:" + this.devicePreference;
      control.remoteMac = false;
      this.applyMapping(readMapping(this.mappingKey));
      control.invertWheel = readMousePreference("invertWheel:" + this.devicePreference, false);
      control.autoKeyboard = readMousePreference("autoKeyboard:" + this.devicePreference, false);
      control.setViewOnly(false);
      this.active = true;
      this.videoReady = false;
      this.orbPosition = null;
      this.keyboardPosition = null;
      this.wasLandscape = undefined;
      control.virtualMouse.manualPosition = null;
      control.hideVirtualKeyboard();
      this.close();
    }

    stop() {
      this.filePickerSession = null;
      window.CrossDeskFileManager?.hide();
      this.endDrag(null, true);
      this.close();
      this.active = false;
      this.videoReady = false;
      this.setConnected(false);
      control.hideVirtualKeyboard();
      control.cancelLocalInput();
      this.updateMouse();
    }

    setConnected(connected) {
      this.connected = connected;
      panel.querySelectorAll("[data-needs-connection]").forEach(button => button.disabled = !connected);
      if (!connected) {
        control.cancelLocalInput();
        control.hideVirtualKeyboard();
      }
      this.updateMouse();
      this.renderResolutions(window.CrossDeskDisplayResolutions);
    }

    setVideoReady() {
      if (!this.active) return;
      this.videoReady = true;
      this.updateMouse();
    }

    showPage(page) {
      if (!pageTitles[page] || (control.viewOnly && ["files", "clipboard", "mapping"].includes(page))) return;
      // Match the desktop capability fallback: absent/false means the original
      // file picker and file channels, without opening directory RPC access.
      if (page === "files" && window.CrossDeskFiles?.browser?.supported === true) {
        this.close();
        window.CrossDeskFileManager?.open(window.CrossDeskFiles);
        return;
      }
      control.cancelLocalInput();
      control.lockedPanel.closeMenu();
      this.page = page;
      panel.dataset.page = page;
      panel.hidden = false;
      shield.hidden = false;
      orb.setAttribute("aria-expanded", "true");
      byId("session-menu-title").textContent = pageTitles[page];
      byId("session-menu-back").hidden = page === "main" || page === "disconnect";
      byId("disconnect-connected").hidden = ["disconnect", "clipboard", "mapping"].includes(page);
      panel.querySelectorAll("[data-session-page]").forEach(el => el.hidden = el.dataset.sessionPage !== page);
      if (page === "disconnect") control.hideVirtualKeyboard();
      if (page === "mapping") {
        this.mappingDraft = this.mapping.map(rule => ({ ...rule }));
        this.renderMapping();
      }
      if (page === "files" || page === "clipboard" || page === "mapping") {
        // Native pickers and editable text need the browser's regular pointer.
        if (document.pointerLockElement) document.exitPointerLock?.();
      }
      this.updateMouse();
      this.renderSettings(window.CrossDeskVideoSettings);
      this.renderResolutions(window.CrossDeskDisplayResolutions);
      this.renderNetwork(window.CrossDeskStats);
      this.renderFiles(window.CrossDeskFiles);
      this.renderClipboard(window.CrossDeskClipboard);
      (page === "disconnect" ? byId("session-disconnect-cancel") : byId("session-menu-close")).focus({ preventScroll: true });
    }

    close() {
      control.lockedPanel.closeMenu();
      panel.hidden = true;
      shield.hidden = true;
      orb.setAttribute("aria-expanded", "false");
      this.page = "main";
      panel.dataset.page = "main";
      this.fileRows.clear();
      byId("file-transfer-list").replaceChildren();
      this.updateMouse();
      if (panel.contains(document.activeElement)) orb.focus({ preventScroll: true });
    }

    updateMouse() {
      const visible = !control.viewOnly && this.active && this.connected && this.videoReady && this.mouseVisible;
      byId("session-view-only").setAttribute("aria-pressed", String(control.viewOnly));
      for (const id of ["session-keyboard", "session-mapping", "session-mouse", "session-fixed-pointer", "session-invert-wheel", "session-files", "session-clipboard"])
        byId(id).hidden = control.viewOnly;
      if (!visible && this.drag?.target === mouse) this.endDrag(null, true);
      grip.hidden = control.virtualMouse.fixedPointer;
      mouse.classList.toggle("fixed-pointer", control.virtualMouse.fixedPointer);
      byId("session-mouse-mode").hidden = control.viewOnly || (visible && control.virtualMouse.fixedPointer);
      if (visible && control.virtualMouse.fixedPointer && document.pointerLockElement === control.elements.video) {
        document.exitPointerLock?.();
      }
      mouse.style.display = visible ? "flex" : "none";
      if (!this.active) control.virtualMouse.layout(null);
      byId("session-mouse-label").textContent = this.mouseVisible ? "收起鼠标" : "虚拟鼠标";
      byId("session-mouse").setAttribute("aria-pressed", String(this.mouseVisible));
      byId("session-fixed-pointer").setAttribute("aria-pressed", String(control.virtualMouse.fixedPointer));
      byId("session-invert-wheel").setAttribute("aria-pressed", String(control.invertWheel));
      const autoKeyboard = byId("session-auto-keyboard");
      autoKeyboard.hidden = control.viewOnly || !control.state.isMobile || !control.supportsTextFocus;
      autoKeyboard.setAttribute("aria-pressed", String(control.autoKeyboard));
      byId("session-mouse-mode-label").textContent = control.state.mobileControlMode === "relative" ? "相对鼠标" : "绝对鼠标";
      this.layout();
    }

    renderClipboard(clipboard) {
      const ready = clipboard?.ready;
      const state = byId("clipboard-state");
      state.hidden = !!ready;
      state.textContent = ready ? "" : clipboard?.state === "unsupported"
        ? "被控端不支持剪贴板同步，仍可正常远控" : clipboard?.closed ? "连接已断开" : "正在连接…";
      byId("clipboard-automatic").disabled = !ready;
      byId("clipboard-automatic").setAttribute("aria-checked", String(!!ready && !!clipboard?.automatic));
      byId("clipboard-permissions").hidden = !ready;
      byId("clipboard-permissions").textContent = !ready ? "" : clipboard?.automatic
        ? (!clipboard.readGranted || !clipboard.writeGranted)
          ? "权限受限，可手动发送或复制" : "在此页面自动同步复制的文本"
        : "开启后，在此页面同步复制的文本";
      byId("clipboard-send-local").disabled = !ready || !!clipboard.pending;
      byId("clipboard-send-text").disabled = !ready || !!clipboard.pending;
      byId("clipboard-copy-remote").disabled = !ready || !clipboard.remoteText;
      const remote = byId("clipboard-remote"), text = clipboard?.remoteText || "";
      if (remote.value !== text) remote.value = text;
      if (clipboard?.closed || this.clipboardSession !== clipboard) {
        byId("clipboard-local").value = "";
        byId("clipboard-manual").open = false;
      }
      this.clipboardSession = clipboard;
      byId("clipboard-feedback").textContent = clipboard?.status || "";
      if (this.page === "clipboard") this.layout();
    }

    showClipboardManual(field) {
      byId("clipboard-manual").open = true;
      this.layout();
      if (this.page === "clipboard" && !panel.hidden)
        byId(field === "receive" ? "clipboard-remote" : "clipboard-local").focus();
    }

    renderSettings(state) {
      const selection = state?.selection || session.defaultVideoSettings;
      const frameRates = state?.frameRates || [30, 60];
      panel.querySelectorAll("[data-setting]").forEach(button => {
        const value = Number(button.dataset.value);
        button.hidden = button.dataset.setting === "frame_rate" && !frameRates.includes(value);
        button.disabled = button.hidden || !state?.supported;
        button.setAttribute("aria-pressed", String(selection[button.dataset.setting] === value));
      });
      const failed = ["failed", "rejected", "timeout"].includes(state?.status);
      byId("video-settings-feedback").textContent = !state?.supported
        ? "连接建立后可调整，需被控端支持。"
        : failed ? "调整失败，请重试。" : state.status === "pending" ? "正在应用…" : "";
      byId("video-settings-retry").hidden = !failed || !state?.supported;
      this.layout();
    }

    applyMapping(rules) {
      this.mapping = rules;
      control.keyReplacements = new Map(rules.filter(rule => rule.enabled).map(rule => [rule.source, rule.target]));
    }

    renderMapping() {
      const list = byId("mapping-rules");
      list.replaceChildren();
      byId("mapping-error").textContent = "";
      byId("mapping-add").disabled = this.mappingDraft.length >= 64;
      const remote = new Map(targets);
      if (control.remoteMac) remote.set(91, "Command").set(17, "Control").set(18, "Option");
      for (const rule of this.mappingDraft) {
        const row = document.createElement("div");
        row.className = "mapping-rule";
        const enabled = document.createElement("input");
        enabled.type = "checkbox";
        enabled.checked = rule.enabled;
        enabled.setAttribute("aria-label", "启用 " + sources.get(rule.source) + " → " + remote.get(rule.target));
        enabled.onchange = () => { rule.enabled = enabled.checked; };
        const choice = (label, keys, field) => {
          const select = document.createElement("select");
          select.setAttribute("aria-label", label);
          for (const [key, name] of keys) {
            if (field === "source" && this.mappingDraft.some(other => rule !== other && other.source === key)) continue;
            select.add(new Option(name, key, false, rule[field] === key));
          }
          select.onchange = () => {
            rule[field] = Number(select.value);
            this.renderMapping();
          };
          return select;
        };
        const remove = document.createElement("button");
        remove.type = "button";
        remove.className = "session-icon-button";
        remove.setAttribute("aria-label", "删除");
        remove.textContent = "×";
        remove.onclick = () => {
          this.mappingDraft = this.mappingDraft.filter(item => item !== rule);
          this.renderMapping();
        };
        row.append(enabled, choice("本地按键", sources, "source"), "→", choice("远端按键", remote, "target"), remove);
        list.append(row);
      }
      this.layout();
    }

    renderResolutions(resolutions) {
      const select = byId("display-resolution"), raw = byId("display-id").value;
      const display = raw === "" ? null : resolutions?.display(Number(raw));
      const signature = JSON.stringify([display || null, !!resolutions?.ready, !!resolutions?.pending]);
      if (this.resolutionContext?.owner !== resolutions || this.resolutionSignature !== signature) {
        // Invalidate pointer-lock menus whose display/mode snapshot has changed.
        if (control.lockedPanel.menu?.select === select) control.lockedPanel.closeMenu();
        this.resolutionSignature = signature;
        this.resolutionContext = { owner: resolutions, displayId: display?.display_id, displayKey: display?.display_key };
        select.replaceChildren();
        const label = mode => `${mode.width} × ${mode.height}`;
        if (display) {
          const modes = display.modes.filter((mode, index, all) => all.findIndex(other =>
            mode.width === other.width && mode.height === other.height) === index);
          if (!modes.some(mode => mode.width === display.width && mode.height === display.height)) modes.unshift(display);
          for (const mode of modes) {
            const option = document.createElement("option");
            option.value = `${mode.width}x${mode.height}`;
            option.textContent = label(mode) + (mode.width === display.width && mode.height === display.height ? "（当前）" : "");
            option.disabled = !display.modes.some(value => value.width === mode.width && value.height === mode.height);
            select.appendChild(option);
          }
          select.value = `${display.width}x${display.height}`;
        } else {
          const option = document.createElement("option");
          option.textContent = resolutions?.state.status === "waiting" || !resolutions ? "等待被控端信息…" : "设备不支持";
          option.value = ""; select.appendChild(option);
        }
      }
      if (display) select.value = `${display.width}x${display.height}`;
      select.disabled = control.viewOnly || !this.connected || !resolutions?.ready || !display?.modes.length || resolutions.pending;
      select.setAttribute("aria-busy", String(!!resolutions?.pending));
      const status = resolutions?.state.status;
      byId("display-resolution-feedback").textContent = !resolutions?.ready ? "连接建立后可调整。"
        : resolutions.pending ? "等待电脑端确认…"
        : ["failed", "timeout"].includes(status) ? "调整失败，请重新选择分辨率重试。"
        : !display || !display.modes.length ? "被控端未提供此显示器的可用分辨率。"
        : resolutions.state.storageFailed ? "分辨率已生效，但浏览器未能保存此设置。" : "";
      this.layout();
    }

    renderNetwork(stats) {
      if (panel.hidden || this.page !== "network") return;
      const finite = (value, suffix) => Number.isFinite(value) ? `${Math.round(value)}${suffix}` : "—";
      const values = {
        resolution: stats?.width && stats.height ? `${stats.width} × ${stats.height}` : "—",
        fps: finite(stats?.fps, " fps"),
        bitrate: Number.isFinite(stats?.received_bps) ? `${(stats.received_bps / 1000000).toFixed(2)} Mbps` : "—",
        loss: stats?.packets > 0 ? `${(stats.lost / stats.packets * 100).toFixed(1)}%` : "—",
        rtt: finite(stats?.rtt_ms, " ms"), buffer: finite(stats?.jitter_ms, " ms"),
        decode: finite(stats?.decode_ms, " ms"),
        route: stats?.route === "relay" ? `中继${stats.protocol ? " / " + stats.protocol.toUpperCase() : ""}`
          : stats?.route === "direct" ? "直连" : "—",
      };
      for (const [key, value] of Object.entries(values)) byId(`network-${key}`).textContent = value;
      this.layout();
    }

    renderFiles(files) {
      const busy = (files?.items || []).filter(item => ["queued", "sending", "receiving", "saving"].includes(item.status)).length;
      byId("session-files-label").textContent = busy ? `文件传输 (${busy})` : "文件传输";
      orb.classList.remove("has-file-updates");
      orb.setAttribute("aria-label", "远程控制菜单");
      if (panel.hidden || this.page !== "files") {
        this.fileRows.clear();
        byId("file-transfer-list").replaceChildren();
        return;
      }
      this.renderLegacyFiles(files);
    }

    renderLegacyFiles(files) {
      const format = bytes => bytes < 1024 ? `${bytes} B` : bytes < 1024 * 1024
        ? `${(bytes / 1024).toFixed(1)} KiB` : bytes < 1024 * 1024 * 1024
        ? `${(bytes / (1024 * 1024)).toFixed(1)} MiB` : `${(bytes / (1024 * 1024 * 1024)).toFixed(1)} GiB`;
      const labels = { queued: "排队中", sending: "发送中", receiving: "接收中", saving: "正在保存",
        completed: "已完成", cancelled: "已取消", failed: "失败" };
      const items = files?.items || [], list = byId("file-transfer-list");
      byId("file-transfer-select").disabled = !files?.ready;
      byId("file-transfer-storage").textContent = !files || files.canWriteFiles
        ? "接收文件边传输边保存到浏览器下载目录。保存位置沿用浏览器设置。"
        : "当前页面无法流式接收，请使用支持 Service Worker 的浏览器，通过 HTTPS 或 localhost 打开；仍可发送文件。";
      byId("file-transfer-status").hidden = !!files?.ready;
      byId("file-transfer-status").textContent = files?.ready ? ""
        : files?.state === "unsupported" ? "被控端暂不支持与 Web 控制端传输文件，请升级被控端客户端。"
        : files?.state === "closed" ? "文件通道已断开，请重新连接。" : "等待文件通道连接…";
      byId("file-transfer-feedback").textContent = files?.error || "";
      byId("file-transfer-empty").hidden = items.length > 0;
      for (const [item, row] of this.fileRows) if (!items.includes(item)) {
        row.element.remove();
        this.fileRows.delete(item);
      }
      for (const item of items) {
        let row = this.fileRows.get(item);
        if (!row) {
          const element = document.createElement("li");
          element.className = "file-transfer-item";
          const header = document.createElement("div");
          header.className = "file-transfer-header";
          const name = document.createElement("strong"), detail = document.createElement("p");
          name.textContent = item.name;
          name.title = item.name;
          const progress = document.createElement("progress");
          progress.max = 1;
          progress.setAttribute("aria-label", `${item.name} 传输进度`);
          const actions = document.createElement("div");
          actions.className = "file-transfer-actions";
          const cancel = document.createElement("button"), remove = document.createElement("button");
          cancel.type = remove.type = "button";
          cancel.textContent = "取消";
          cancel.setAttribute("aria-label", `取消${item.direction === "send" ? "发送" : "接收"} ${item.name}`);
          remove.className = "file-transfer-remove";
          remove.textContent = "×";
          remove.setAttribute("aria-label", `移除记录 ${item.name}`);
          remove.title = "移除";
          cancel.addEventListener("click", () => files.cancel(item));
          remove.addEventListener("click", () => files.remove(item));
          header.append(name, remove);
          actions.append(cancel);
          element.append(header, detail, progress, actions);
          list.append(element);
          row = { element, detail, progress, actions, cancel, remove };
          this.fileRows.set(item, row);
        }
        const running = ["queued", "sending", "receiving", "saving"].includes(item.status);
        row.detail.textContent = `${item.direction === "send" ? "发送" : "接收"} · ${labels[item.status]} · ${format(item.bytes)} / ${format(item.total)}${item.detail ? " · " + item.detail : ""}`;
        row.progress.value = item.status === "completed" ? 1 : item.total ? item.bytes / item.total : 0;
        row.actions.hidden = !running;
        row.cancel.hidden = !running;
        row.remove.hidden = running;
      }
      this.layout();
    }

    beginDrag(event, target) {
      if (target === mouse && control.virtualMouse.fixedPointer) return;
      if (event.target.closest("#keyboard-close") || (event.button !== undefined && event.button !== 0) || this.drag) return;
      const touch = event.touches?.[0];
      if (event.touches && event.touches.length !== 1) return;
      const point = touch || event, rect = target.getBoundingClientRect();
      if (touch) event.preventDefault();
      control.cancelLocalInput();
      control.setDraggingPanel(true);
      if (target === mouse) mouse.classList.add("is-dragging");
      this.drag = { target, touchId: touch?.identifier, x: point.clientX, y: point.clientY,
        left: rect.left, top: rect.top, moved: false };
      this.suppressClick = false;
    }

    moveDrag(event) {
      const drag = this.drag;
      if (!drag) return;
      const point = drag.touchId === undefined ? event : Array.from(event.touches || []).find(t => t.identifier === drag.touchId);
      if (!point || !Number.isFinite(point.clientX)) return;
      const dx = point.clientX - drag.x, dy = point.clientY - drag.y;
      if (!drag.moved && Math.hypot(dx, dy) < 4) return;
      event.preventDefault();
      drag.moved = true;
      if (drag.target === mouse) {
        control.virtualMouse.moveGripBy(dx, dy);
        drag.x = point.clientX;
        drag.y = point.clientY;
        return;
      }
      if (drag.target === orb) this.close();
      const position = this.place(drag.target, drag.left + dx, drag.top + dy);
      if (drag.target === orb) this.orbPosition = position;
      else this.keyboardPosition = position;
      this.layout();
    }

    endDrag(event, cancelled = false) {
      const drag = this.drag;
      if (!drag) return;
      if (event && !event.changedTouches && (drag.touchId !== undefined || event.button !== 0)) return;
      if (event?.changedTouches && !Array.from(event.changedTouches).some(t => t.identifier === drag.touchId)) return;
      this.drag = null;
      control.setDraggingPanel(false);
      if (drag.target === mouse) mouse.classList.remove("is-dragging");
      this.suppressClick = drag.target === orb && (drag.moved || cancelled);
      if (drag.touchId !== undefined && !drag.moved && !cancelled && drag.target === orb) {
        this.toggle();
        this.suppressClick = true;
      }
    }

    toggle() {
      if (panel.hidden) this.showPage("main");
      else this.close();
    }

    bindEvents() {
      orb.addEventListener("click", () => {
        if (this.suppressClick) { this.suppressClick = false; return; }
        this.toggle();
      });
      for (const [target, draggable] of [[orb, orb], [byId("keyboard-header"), keyboard], [grip, mouse]]) {
        target.addEventListener("mousedown", event => this.beginDrag(event, draggable));
        target.addEventListener("touchstart", event => this.beginDrag(event, draggable), { passive: false });
      }
      grip.addEventListener("keydown", event => {
        const steps = { ArrowLeft: [-8, 0], ArrowRight: [8, 0], ArrowUp: [0, -8], ArrowDown: [0, 8] };
        const step = steps[event.key];
        if (!step) return;
        event.preventDefault();
        control.virtualMouse.moveGripBy(...step);
      });
      document.addEventListener("mousemove", event => this.moveDrag(event));
      document.addEventListener("touchmove", event => this.moveDrag(event), { passive: false });
      document.addEventListener("mouseup", event => this.endDrag(event, event.crossdeskPointerCancelled));
      document.addEventListener("touchend", event => this.endDrag(event));
      document.addEventListener("touchcancel", event => this.endDrag(event, true));
      document.addEventListener("pointercancel", event => {
        if (event.pointerType !== "touch" && this.drag?.touchId === undefined) this.endDrag(null, true);
      });
      window.addEventListener("blur", () => { this.endDrag(null, true); control.cancelLocalInput(); });
      document.addEventListener("visibilitychange", () => {
        if (document.hidden) { this.endDrag(null, true); control.cancelLocalInput(); }
      });
      window.addEventListener("resize", () => this.layout());
      window.visualViewport?.addEventListener("resize", () => this.layout());
      window.visualViewport?.addEventListener("scroll", () => this.layout());
      shield.addEventListener("click", () => this.close());
      byId("session-menu-close").addEventListener("click", () => this.close());
      byId("session-menu-back").addEventListener("click", () => this.showPage("main"));
      byId("mapping-add").addEventListener("click", () => {
        const source = [...sources.keys()].find(key => !this.mappingDraft.some(rule => rule.source === key));
        if (!source || this.mappingDraft.length >= 64) return;
        this.mappingDraft.unshift({ source, target: source === 91 || source === 92 ? 17 : 91, enabled: true });
        this.renderMapping();
      });
      byId("mapping-reset").addEventListener("click", () => {
        this.mappingDraft = [];
        this.renderMapping();
      });
      byId("mapping-save").addEventListener("click", () => {
        try {
          window.localStorage.setItem(this.mappingKey, JSON.stringify(this.mappingDraft));
        } catch (_) {
          byId("mapping-error").textContent = "保存失败，请允许浏览器使用本地存储后重试。";
          return;
        }
        this.applyMapping(this.mappingDraft);
        this.close();
        control.elements.video.focus({ preventScroll: true });
      });
      byId("clipboard-manual").addEventListener("toggle", () => this.layout());
      byId("clipboard-automatic").addEventListener("click", () => void window.CrossDeskClipboard?.toggleAutomatic());
      byId("clipboard-send-local").addEventListener("click", () => void window.CrossDeskClipboard?.sendLocal());
      byId("clipboard-copy-remote").addEventListener("click", () => void window.CrossDeskClipboard?.writeRemote());
      byId("clipboard-send-text").addEventListener("click", async () => {
        const clipboard = window.CrossDeskClipboard;
        if (!clipboard?.ready) return;
        try {
          await clipboard.sendText(byId("clipboard-local").value);
          clipboard.feedback("已发送到远端", { transient: true });
        } catch (error) { clipboard.feedback(error.message); }
      });
      byId("file-transfer-select").addEventListener("click", () => {
        if (!window.CrossDeskFiles?.ready) return;
        control.cancelLocalInput();
        this.filePickerSession = window.CrossDeskFiles;
        byId("file-transfer-input").click();
      });
      byId("file-transfer-input").addEventListener("cancel", () => { this.filePickerSession = null; });
      byId("file-transfer-input").addEventListener("change", event => {
        const files = this.filePickerSession;
        this.filePickerSession = null;
        try {
          // Like the desktop picker generation check, never send to a new
          // connection if the picker outlives its original session.
          if (files === window.CrossDeskFiles && files?.ready && event.target.files?.length)
            files.enqueue(Array.from(event.target.files));
        } catch (error) { files.error = error.message; files.notify(true); }
        finally { event.target.value = ""; }
      });
      panel.querySelectorAll("[data-page]").forEach(button => button.addEventListener("click", () => this.showPage(button.dataset.page)));
      panel.querySelectorAll("[data-setting]").forEach(button => button.addEventListener("click", () => {
        const settings = window.CrossDeskVideoSettings;
        if (!settings?.supported) return;
        session.requestVideoSettings({ ...settings.selection, [button.dataset.setting]: Number(button.dataset.value) });
      }));
      byId("video-settings-retry").addEventListener("click", () => {
        const values = window.CrossDeskVideoSettings?.requested;
        if (values) session.requestVideoSettings(values);
      });
      byId("display-resolution").addEventListener("change", event => {
        const context = this.resolutionContext;
        const [width, height] = event.target.value.split("x").map(Number);
        if (context) session.requestDisplayResolution(context.owner, context.displayId, context.displayKey, { width, height });
        this.renderResolutions(window.CrossDeskDisplayResolutions);
      });
      byId("session-view-only").addEventListener("click", () => {
        this.filePickerSession = null;
        control.setViewOnly(!control.viewOnly);
        if (control.viewOnly && control.state.isMobile) this.close();
        else this.updateMouse();
        this.renderResolutions(window.CrossDeskDisplayResolutions);
      });
      byId("session-keyboard").addEventListener("click", () => {
        this.close(); control.toggleVirtualKeyboard();
      });
      byId("session-mouse").addEventListener("click", () => {
        control.cancelLocalInput();
        this.mouseVisible = !this.mouseVisible;
        saveMousePreference("virtualMouseVisible", this.mouseVisible);
        this.close();
      });
      byId("session-fixed-pointer").addEventListener("click", () => {
        control.cancelLocalInput();
        control.virtualMouse.fixedPointer = !control.virtualMouse.fixedPointer;
        saveMousePreference("fixedMousePointer", control.virtualMouse.fixedPointer);
        this.updateMouse();
      });
      byId("session-auto-keyboard").addEventListener("click", () => {
        control.autoKeyboard = !control.autoKeyboard;
        saveMousePreference("autoKeyboard:" + this.devicePreference, control.autoKeyboard);
        this.updateMouse();
      });
      byId("session-invert-wheel").addEventListener("click", () => {
        control.invertWheel = !control.invertWheel;
        saveMousePreference("invertWheel:" + this.devicePreference, control.invertWheel);
        this.updateMouse();
      });
      byId("session-mouse-mode").addEventListener("click", () => {
        const mode = control.state.mobileControlMode === "relative" ? "absolute" : "relative";
        control.setMouseMode(mode);
        this.updateMouse();
      });
      byId("session-disconnect-cancel").addEventListener("click", () => this.showPage("main"));
      byId("session-disconnect-confirm").addEventListener("click", () => session.disconnect());
      document.addEventListener("keydown", event => {
        if (panel.hidden || !this.active) return;
        if (event.key === "Escape") {
          event.preventDefault();
          this.page === "main" ? this.close() : this.showPage("main");
        } else if (event.key === "Tab") {
          const buttons = [...panel.querySelectorAll("button:not(:disabled), select:not(:disabled), input[type=checkbox], textarea:not(:disabled), summary, a[href]")]
            .filter(el => el.getClientRects().length && (el.tagName === "SUMMARY" || !el.closest("details:not([open])")));
          const i = buttons.indexOf(document.activeElement), next = (i + (event.shiftKey ? -1 : 1) + buttons.length) % buttons.length;
          event.preventDefault(); buttons[next]?.focus();
        }
      });
    }
  }
  window.CrossDeskSessionControls = new SessionControls();
})();
