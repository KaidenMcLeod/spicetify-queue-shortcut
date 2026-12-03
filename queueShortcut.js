// Press the keybind ('Q' by default) to add the hovered song to queue, or
// select multiple songs to add them to queue all at once.
// Change the keybind under the profile menu -> "Add to queue shortcut keybind"
(function queueShortcut() {
  const VERSION = "2.0.0";
  if (window.__queueShortcut) return; // a second copy of this file is loaded; one is enough
  window.__queueShortcut = VERSION;

  const DEFAULT_KEY = "q";
  const STORAGE_KEY = "queueShortcut:key";
  const MENU_LABEL = "Add to queue shortcut keybind";
  const ROW = '[role="row"][aria-rowindex]';
  const LIST = '[role="grid"], [role="treegrid"], [role="table"], [role="rowgroup"], [role="listbox"]';

  const notify = (msg, isError) => {
    const show = window.Spicetify?.showNotification;
    if (show) show(msg, isError);
    else console.warn("[queue-shortcut]", msg);
  };

  // -- Finding the track a row shows --
  const TRACK_URI = /^spotify:(track|episode|local):/;
  const ok = (u) => (typeof u === "string" && TRACK_URI.test(u) ? u : null);

  // 1. The title link, where the row has one (playlists, Liked Songs, search). It is part
  //    of what is on screen, so it can't be out of date.
  const uriFromLink = (row) => {
    const href = row.querySelector('a[href*="/track/"], a[href*="/episode/"]')?.getAttribute("href");
    const m = href?.match(/\/(track|episode)\/([A-Za-z0-9]+)/);
    return m ? `spotify:${m[1]}:${m[2]}` : null;
  };

  // 2. React's data for the row (album pages, local files — rows with no link).
  //
  // React keeps two copies of every component and swaps them on each update. The pointer
  // it leaves on a DOM element can be either copy, so reading props straight off it gives
  // the previous update's data every other time — and Spotify reuses row elements as you
  // scroll, so "previous" means the track that was in that row before. Instead, start at
  // the root of the copy that is on screen and walk down to the element, keeping the path.
  const committedPath = (el) => {
    const key = Object.keys(el).find((k) => k.startsWith("__reactFiber$"));
    if (!key) return null;
    let top = el[key];
    for (let i = 0; top.return && i < 100000; i++) top = top.return;
    const root = top.stateNode?.current ?? top;

    const find = (prune) => {
      const path = [root];
      let f = root.child;
      while (f) {
        if (f.stateNode === el) return [...path, f];
        // an element that doesn't contain ours can't lead to it (portals aside — see below)
        const deadEnd = prune && f.stateNode instanceof Element && !f.stateNode.contains(el);
        if (f.child && !deadEnd) {
          path.push(f);
          f = f.child;
          continue;
        }
        while (!f.sibling) {
          f = path.pop();
          if (!f || f === root) return null;
        }
        f = f.sibling;
      }
      return null;
    };
    return find(true) ?? find(false); // second pass covers content rendered through a portal
  };

  // Look through the elements a component renders for a track uri.
  const searchElements = (obj, depth = 0) => {
    if (!obj || typeof obj !== "object" || depth > 15) return null;
    const hit = ok(obj.uri) ?? ok(obj.item?.uri) ?? ok(obj.track?.uri);
    if (hit) return hit;
    const kids = obj.children ?? obj.props?.children;
    for (const kid of Array.isArray(kids) ? kids : kids ? [kids] : []) {
      const r = searchElements(kid?.props ?? kid, depth + 1);
      if (r) return r;
    }
    return obj.props && obj.props !== obj ? searchElements(obj.props, depth + 1) : null;
  };

  const uriFromReact = (row) => {
    // Spotify 1.3.4+ no longer hands the uri to the row element; it sits on one of the
    // components wrapped around it. Check those, nearest first, starting inside the row.
    const start = row.querySelector(':scope > [role="presentation"]') ?? row;
    const path = committedPath(start) ?? committedPath(row);
    if (!path) return null;
    for (let i = path.length - 1, steps = 0; i >= 0 && steps < 16; i--, steps++) {
      const f = path[i];
      const el = f.stateNode instanceof Element ? f.stateNode : null;
      // stop at the list itself: anything from there up is not about this one row
      if (el && !row.contains(el) && (el.matches(LIST) || el.querySelectorAll(ROW).length > 1)) break;
      const p = f.memoizedProps;
      const hit = ok(p?.uri) ?? ok(p?.item?.uri) ?? ok(p?.track?.uri) ?? ok(p?.children?.props?.uri);
      if (hit) return hit;
    }
    const rowFiber = path.find((f) => f.stateNode === row) ?? path[path.length - 1];
    return searchElements(rowFiber.memoizedProps);
  };

  const uriFromRow = (row) => uriFromLink(row) ?? uriFromReact(row);

  // -- Which rows the key applies to --
  const hoveredRow = () => [...document.querySelectorAll(`${ROW}:hover`)].pop() ?? null;
  const selectedRows = () => {
    const scope = document.querySelector("#main-view") ?? document;
    const rows = [...scope.querySelectorAll('[aria-selected="true"]')].map((el) => el.closest(ROW)).filter(Boolean);
    return [...new Set(rows)];
  };

  async function queueUnderCursor() {
    const hovered = hoveredRow();
    const selected = selectedRows();

    let rows = [];
    if (hovered && !selected.includes(hovered)) rows = [hovered]; // hovering an unselected track → just that one
    else if (selected.length) rows = selected;                     // hovering one of a selection → the lot

    if (!rows.length) return notify("Nothing to queue — hover or select a track first", true);
    const uris = [...new Set(rows.map(uriFromRow).filter(Boolean))];
    if (!uris.length) return notify("Couldn't work out which track that is", true);

    const player = window.Spicetify?.Platform?.PlayerAPI;
    if (!player?.addToQueue) return notify("Spotify isn't ready yet — try again in a moment", true);
    try {
      await player.addToQueue(uris.map((uri) => ({ uri }))); // shows Spotify's own "Added to queue"
    } catch (err) {
      console.error("[queue-shortcut]", err);
      notify(`Couldn't add to queue: ${err?.message ?? err}`, true);
    }
  }

  // -- The keybind --
  let currentKey = DEFAULT_KEY;
  try {
    currentKey = localStorage.getItem(STORAGE_KEY) || DEFAULT_KEY;
  } catch {}

  // Turn a key event into a "ctrl+shift+q" style string (by physical key, so it doesn't
  // depend on keyboard layout or on Shift changing the character).
  const KEY_NAMES = {
    Space: "space", Enter: "enter", Backspace: "backspace", Delete: "del", Insert: "ins",
    Home: "home", End: "end", PageUp: "pageup", PageDown: "pagedown",
    ArrowUp: "up", ArrowDown: "down", ArrowLeft: "left", ArrowRight: "right",
    Minus: "-", Equal: "=", Comma: ",", Period: ".", Slash: "/", Semicolon: ";", Quote: "'",
    BracketLeft: "[", BracketRight: "]", Backslash: "\\", Backquote: "`",
  };
  const comboFromEvent = (e) => {
    const c = e.code || "";
    const key =
      KEY_NAMES[c] ??
      (/^Key[A-Z]$/.test(c) ? c[3].toLowerCase()
        : /^(Digit|Numpad)\d$/.test(c) ? c.slice(-1)
        : /^F\d{1,2}$/.test(c) ? c.toLowerCase()
        : null);
    if (!key) return null; // a modifier on its own, or a key that can't be bound
    const mods = [e.ctrlKey && "ctrl", e.altKey && "alt", e.shiftKey && "shift", e.metaKey && "meta"].filter(Boolean);
    return [...mods, key].join("+");
  };

  // A plain key must not fire while you're typing; a Ctrl/Alt combo or an F-key is fine anywhere.
  const TEXT_INPUTS = /^(text|search|email|url|tel|password|number|)$/i;
  const isTextField = (el) =>
    !!el && (el.isContentEditable || el.tagName === "TEXTAREA" || (el.tagName === "INPUT" && TEXT_INPUTS.test(el.getAttribute("type") ?? "")));
  const typesText = (combo) => !/(^|\+)(ctrl|alt|meta)\+/.test(combo) && !/(^|\+)f\d{1,2}$/.test(combo);

  window.addEventListener(
    "keydown",
    (e) => {
      if (e.isComposing || comboFromEvent(e) !== currentKey) return;
      if (e.target?.closest?.("[data-queue-shortcut-settings]")) return; // the box that records a new key
      if (isTextField(e.target) && typesText(currentKey)) return;
      e.preventDefault();
      e.stopImmediatePropagation();
      if (!e.repeat) queueUnderCursor(); // holding the key down queues once, not dozens of times
    },
    true
  );

  // -- Profile menu → dialog to change the key --
  const openSettings = () => {
    const S = window.Spicetify;
    const box = document.createElement("div");
    box.setAttribute("data-queue-shortcut-settings", "");
    box.innerHTML = `
      <p style="margin:0 0 12px">Click the box, then press the key or combination you want.</p>
      <input readonly style="width:100%;box-sizing:border-box;padding:10px;font-size:16px;text-align:center;border-radius:4px;border:1px solid #777;background:transparent;color:inherit">
      <div style="display:flex;gap:8px;align-items:center;margin-top:16px">
        <span style="margin-right:auto;opacity:.6;font-size:12px">v${VERSION}</span>
        <button data-reset style="padding:8px 16px;border-radius:20px;border:1px solid #777;background:transparent;color:inherit;cursor:pointer">Reset to Q</button>
        <button data-save style="padding:8px 16px;border-radius:20px;border:0;background:#1ed760;color:#000;font-weight:700;cursor:pointer">Save</button>
      </div>`;
    const input = box.querySelector("input");
    let pending = currentKey;
    input.value = pending;
    input.addEventListener("keydown", (e) => {
      if (e.code === "Escape" || e.code === "Tab") return; // leave these to the dialog
      e.preventDefault();
      e.stopPropagation();
      const combo = comboFromEvent(e);
      if (combo) input.value = pending = combo;
    });
    box.querySelector("[data-reset]").onclick = () => (input.value = pending = DEFAULT_KEY);
    box.querySelector("[data-save]").onclick = () => {
      currentKey = pending;
      try {
        localStorage.setItem(STORAGE_KEY, pending);
      } catch {}
      S.PopupModal.hide();
      notify(`Queue shortcut set to ${pending}`);
    };
    S.PopupModal.display({ title: MENU_LABEL, content: box });
    setTimeout(() => input.focus(), 50);
  };

  // The shortcut above doesn't wait for this: if the menu isn't available yet (or ever),
  // the key still works.
  (function addMenuItem(tries = 0) {
    const Menu = window.Spicetify?.Menu;
    if (Menu?.Item) {
      try {
        new Menu.Item(MENU_LABEL, false, openSettings).register();
      } catch (err) {
        console.warn("[queue-shortcut] couldn't add the menu item", err);
      }
    } else if (tries < 200) setTimeout(() => addMenuItem(tries + 1), 300);
  })();
})();
