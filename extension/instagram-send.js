// Share dialog shapes and selection checks adapted from the bundled DM selector.
(() => {
  "use strict";
  if (globalThis.reelSenderInstalled) return;
  globalThis.reelSenderInstalled = true;

  const dom = globalThis.ReelDOM;
  const shareIconSelector = [
    'svg[aria-label="공유하기"]', 'svg[aria-label="공유"]', 'svg[aria-label="게시물 공유"]',
    'svg[aria-label="Share"]', 'svg[aria-label="Share post"]', 'svg[aria-label="Share reel"]'
  ].join(",");
  const ariaModalDialogSelector = '[role="dialog"][aria-modal="true"]';
  const shareDialogSelector = `${ariaModalDialogSelector}:is([aria-label="공유"],[aria-label="Share"])`;
  const modalSelector = 'dialog:modal, [aria-modal="true"]:is([role="dialog"], [role="alertdialog"])';
  const recipientTileSelector = 'div[role="button"][tabindex="0"]';
  const recipientListSelector = '[role="listbox"][aria-multiselectable="true"]';
  const recipientOptionSelector = '[role="option"]';
  const recipientCheckboxSelector = 'input[type="checkbox"][name="IGDRecipientContactSearchResultCheckbox"][aria-label]';
  const disabledSelector = ':disabled,[disabled],[aria-disabled="true"]';
  const buttonSelector = 'button, [role="button"]';
  const searchSelector = 'input[name="queryBox"]';
  const shareCommentSelector = 'input[name="shareCommentText"]';
  const sendLabel = /^(?:(?:(?<koreanCount>\d+)\s*명에게\s*)?(?<koreanSeparate>따로\s*)?보내기|Send(?<englishSeparate>\s+separately)?(?:\s+to\s+(?<englishCount>\d+)\s+(?:person|people|recipients?))?)$/i;
  const checkIconSelector = [
    'svg[aria-label="속이 채워진 체크 표시 아이콘"]',
    'svg[aria-label="Filled checkmark icon" i]', 'svg[aria-label="Filled check mark icon" i]'
  ].join(",");
  const selectedRecipientSelector = [
    checkIconSelector,
    `${recipientTileSelector}:is([aria-pressed="true"],[aria-selected="true"],[aria-checked="true"])`,
    `${recipientOptionSelector}[aria-selected="true"]`,
    `${recipientCheckboxSelector}:checked`
  ].join(",");
  const visible = el => el.isConnected && el.getClientRects().length > 0 &&
    getComputedStyle(el).visibility === "visible";
  const isForeground = () => document.visibilityState === 'visible' && document.hasFocus();
  const normalize = text => text.trim().normalize("NFC");
  const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
  let busy = false;

  async function waitFor(read, valid, timeout = 7000) {
    const until = performance.now() + timeout;
    while (performance.now() < until && valid()) {
      const value = read();
      if (value) return value;
      await sleep(100);
    }
    return null;
  }

  function isExposed(element) {
    return visible(element) && !element.closest('[inert], [hidden], [aria-hidden="true"]');
  }

  function hasVisibleArea(element) {
    const { width, height } = element.getBoundingClientRect();
    return width > 0 && height > 0 && element.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true });
  }

  function canInteractWith(element, sourceDialogs = []) {
    if (!isExposed(element)) return false;
    for (const modal of document.querySelectorAll(modalSelector)) {
      if (modal.contains(element)) continue;
      if (modal.matches("dialog:modal")) return false;
      if (!sourceDialogs.includes(modal) && isExposed(modal)) return false;
    }
    return true;
  }

  function openDialogs() {
    return [...document.querySelectorAll(shareDialogSelector)].filter(isExposed);
  }

  function onlyOpenDialog() {
    const dialogs = openDialogs();
    return dialogs.length === 1 ? dialogs[0] : null;
  }

  function emptySearch(dialog) {
    const inputs = dialog.querySelectorAll(searchSelector);
    return inputs.length === 1 && inputs[0].value === "";
  }

  function nameInTile(tile) {
    const labels = tile.querySelectorAll('span[dir="auto"] > span:only-child');
    if (labels.length !== 1 || labels[0].closest(recipientTileSelector) !== tile) return "";
    // A recipient has separate avatar and label regions in the first card wrapper.
    const card = tile.firstElementChild;
    if (card?.tagName !== "DIV" || !card.firstElementChild?.querySelector("img") ||
        !card.children[1]?.contains(labels[0])) return "";
    return normalize(labels[0].textContent);
  }

  function checkboxInOption(option) {
    const checkboxes = option.querySelectorAll(recipientCheckboxSelector);
    if (checkboxes.length !== 1 || checkboxes[0].closest(recipientOptionSelector) !== option) return null;
    return checkboxes[0];
  }

  function readGrid(parent) {
    const isList = parent.matches(recipientListSelector);
    const rowSelector = isList ? recipientOptionSelector : recipientTileSelector;
    const names = [];
    const recipientsByName = new Map();
    for (const tile of parent.children) {
      if (!isExposed(tile)) continue;
      if (!tile.matches(rowSelector)) return null;
      if (!hasVisibleArea(tile)) continue;
      const checkbox = isList ? checkboxInOption(tile) : null;
      const name = isList ? normalize(checkbox?.getAttribute("aria-label") ?? "") : nameInTile(tile);
      if (!name) return null;
      names.push(name);
      // A null entry marks a duplicate. A missing key means the name was absent.
      if (recipientsByName.has(name)) {
        recipientsByName.set(name, null);
        continue;
      }
      const avatar = tile.querySelector("img");
      const accountMarkers = JSON.stringify([
        checkbox?.getAttribute("value"),
        avatar?.getAttribute("src"),
        avatar?.getAttribute("srcset"),
        tile.querySelector("a[href]")?.getAttribute("href")
      ]);
      recipientsByName.set(name, { name, tile, accountMarkers });
    }
    return names.length ? { parent, rowSelector, names, recipientsByName } : null;
  }

  function recipientsIn(dialog) {
    if (!visible(dialog) || !emptySearch(dialog) || dialog.querySelector('[aria-busy="true"],[role="progressbar"]')) return null;
    const parents = new Set(dialog.querySelectorAll(recipientListSelector));
    for (const tile of dialog.querySelectorAll(recipientTileSelector)) parents.add(tile.parentElement);
    let grid = null;
    for (const parent of parents) {
      const candidate = readGrid(parent);
      if (!candidate) continue;
      if (grid) return null;
      grid = candidate;
    }
    return grid;
  }

  function checkboxSelection(option, requireAppState) {
    const checkbox = checkboxInOption(option);
    if (!checkbox || checkbox.indeterminate) return "unknown";

    const checked = String(checkbox.checked);
    const states = [checkbox.getAttribute("aria-checked"), option.getAttribute("aria-selected"), option.getAttribute("aria-checked")]
      .filter(state => state !== null);
    // Native clicks can change checked without changing Instagram's selection.
    if ((requireAppState && !states.length) || states.some(state => state !== checked)) return "unknown";
    if (checkbox.closest(disabledSelector)) {
      return checkbox.checked || option.querySelector(checkIconSelector) ? "unknown" : "disabled-clear";
    }
    return checkbox.checked ? "selected" : "clear";
  }

  function selectionState(tile, requireAppState = false) {
    if (tile.matches(recipientOptionSelector)) return checkboxSelection(tile, requireAppState);
    if (tile.matches('[aria-pressed="mixed"],[aria-checked="mixed"]')) return "unknown";
    const icons = [...tile.querySelectorAll("svg")].filter(hasVisibleArea);
    if (tile.closest(disabledSelector)) {
      const states = ["aria-pressed", "aria-checked", "aria-selected"].map(key => tile.getAttribute(key)).filter(value => value !== null);
      return states.length && states.every(value => value === "false") && !icons.length ? "disabled-clear" : "unknown";
    }
    if (tile.matches('[aria-pressed="true"],[aria-selected="true"],[aria-checked="true"]') ||
        icons.some(icon => icon.matches(checkIconSelector))) {
      return tile.matches('[aria-pressed="false"],[aria-selected="false"],[aria-checked="false"]') ? "unknown" : "selected";
    }
    if (icons.length) return "unknown";
    return "clear";
  }

  function sameRecipient(original, current) {
    return original && current && original.tile === current.tile && original.accountMarkers === current.accountMarkers;
  }

  function isCheckedIn(grid, original, requireAppState = false) {
    const current = grid?.recipientsByName.get(original.name);
    return sameRecipient(original, current) && selectionState(current.tile, requireAppState) === "selected";
  }

  function groupSelectionMatches(grid, attempted, requireAppState = true) {
    if (!grid || !attempted.every(original => isCheckedIn(grid, original, requireAppState))) return false;
    const expected = new Set(attempted.map(recipient => recipient.tile));
    return [...grid.parent.children].every(tile => !tile.matches(grid.rowSelector) ||
      expected.has(tile) || ["clear", "disabled-clear"].includes(selectionState(tile)));
  }

  function sendActionsIn(dialog, grid) {
    const actions = [];
    for (const button of dialog.querySelectorAll(buttonSelector)) {
      if (button.closest('dialog, [role="dialog"], [role="alertdialog"]') !== dialog ||
          grid.parent.contains(button) || !isExposed(button) || !hasVisibleArea(button)) continue;
      const labels = [button.getAttribute("aria-label"), button.innerText]
        .map(label => normalize(label ?? "").match(sendLabel)?.groups).filter(Boolean);
      if (labels.length) actions.push({ button, labels });
    }
    return actions;
  }

  function hasSelectionOutsideGrid(dialog, grid) {
    return [...dialog.querySelectorAll(selectedRecipientSelector)].some(marker => !grid.parent.contains(marker));
  }

  function rosterSignature(grid) {
    return JSON.stringify([...grid.names].sort());
  }

  function waitForStableRoster(dialog, isCurrent) {
    let lastRoster;
    let unchangedSince;
    return waitFor(() => {
      const grid = recipientsIn(dialog);
      const roster = grid && rosterSignature(grid);
      if (!grid || roster !== lastRoster) {
        lastRoster = roster;
        unchangedSince = performance.now();
        return null;
      }
      return performance.now() - unchangedSince >= 400 ? grid : null;
    }, isCurrent);
  }

  function plainSendBaseline(dialog, grid) {
    // Instagram's grid opens without a composer or Send action when nobody is selected.
    if (grid?.rowSelector !== recipientTileSelector || dialog.querySelector(shareCommentSelector) ||
        sendActionsIn(dialog, grid).length || !groupSelectionMatches(grid, []) ||
        hasSelectionOutsideGrid(dialog, grid)) return null;
    return { parent: grid.parent, roster: rosterSignature(grid) };
  }

  function chipName(chip) {
    if (!isExposed(chip) || chip.children.length !== 2) return "";
    const [label, removeSlot] = chip.children;
    const remove = removeSlot.firstElementChild;
    if (!label.matches(buttonSelector) || !isExposed(label) || removeSlot.children.length !== 1 ||
        !remove?.matches(buttonSelector) || !isExposed(remove)) return "";

    const name = normalize(label.innerText || label.getAttribute("aria-label") || "");
    const removeLabels = [remove.getAttribute("aria-label")];
    for (const icon of remove.querySelectorAll('svg[aria-label], img[alt]')) {
      removeLabels.push(icon.getAttribute("aria-label") ?? icon.getAttribute("alt"));
    }
    const matches = removeLabels
      .map(value => normalize(value ?? "").match(/^(?:(.+?)\s*님\s*삭제|Remove\s+(.+))$/i))
      .filter(Boolean);
    return name && matches.length && matches.every(([, korean, english]) => normalize(korean ?? english) === name)
      ? name : "";
  }

  function selectedChipsMatch(dialog, grid, attempted) {
    const search = dialog.querySelector(searchSelector);
    const header = search?.parentElement;
    if (!header || header.contains(grid.parent) || !isExposed(search)) return false;

    // Each selected recipient is a chip beside the search input in the expanded dialog.
    const chips = [...header.children].filter(child => child !== search);
    if (chips.length !== attempted.length) return false;
    const expected = new Set(attempted.map(recipient => recipient.name));
    return chips.every(chip => expected.delete(chipName(chip))) && expected.size === 0;
  }

  function matchingButton(dialog, grid, selected, baseline) {
    if (!grid || !groupSelectionMatches(grid, selected, false) || hasSelectionOutsideGrid(dialog, grid)) return null;
    const composer = dialog.querySelector(shareCommentSelector);
    if (composer && composer.value !== "") return null;
    const candidates = sendActionsIn(dialog, grid).filter(({ button, labels }) => {
      if (button.closest(disabledSelector)) return false;
      // A multi-recipient plain Send may create a group chat.
      if (selected.length > 1 && !labels.every(label => label.koreanSeparate || label.englishSeparate)) return false;
      const counts = labels.map(label => label.koreanCount ?? label.englishCount).filter(Boolean);
      if (counts.length) return counts.every(count => Number(count) === selected.length) && groupSelectionMatches(grid, selected);
      if (grid.rowSelector === recipientOptionSelector) return selectedChipsMatch(dialog, grid, selected);
      return baseline?.parent === grid.parent && baseline.roster === rosterSignature(grid) && groupSelectionMatches(grid, selected);
    });
    return candidates.length === 1 ? candidates[0].button : null;
  }

  function person(tile) {
    if (tile.querySelectorAll('img').length > 1 || /(?:group chat|그룹 채팅)/i.test(tile.getAttribute('aria-label') || '')) return null;
    const checkbox = checkboxInOption(tile);
    const userId = checkbox?.getAttribute('value');
    if (/^[1-9]\d*$/.test(userId || '')) return { identity: 'ig-id:' + userId };
    const path = tile.querySelector('a[href]')?.getAttribute('href');
    const username = path?.match(/^\/([\w.]+)\/?$/)?.[1];
    return username ? { identity: 'ig-user:' + username.toLowerCase() } : {};
  }

  function readPost(id) {
    if (dom.postPath(location.href)?.id !== id) return null;
    const item = dom.current();
    return item?.id === id && dom.stillMatches(item) ? item : null;
  }

  function shareButton(item) {
    const buttons = new Set([...item.root.querySelectorAll(shareIconSelector)].map(icon => icon.closest(buttonSelector))
      .filter(button => button && canInteractWith(button) && !button.closest(':disabled,[aria-disabled="true"]')));
    return buttons.size === 1 ? [...buttons][0] : null;
  }

  async function send(message) {
    const { token, reelId } = message;
    const names = [...new Set((message.names || []).map(normalize).filter(Boolean))];
    const held = [];
    let clicked = false;
    let chosen = [];
    function failed(reason) {
      if (clicked) return { ok: true, status: 'unknown', names: chosen, held, reason };
      const allHeld = names.map(name => held.find(entry => entry.name === name) || { name, reason });
      return { ok: true, status: 'held', names: [], held: allHeld, reason };
    }
    if (busy || !token || !names.length) return failed('발송 준비 상태를 확인할 수 없습니다.');
    busy = true;
    const listener = new AbortController();
    let interrupt = false;
    for (const event of ['pointerdown', 'keydown']) {
      document.addEventListener(event, e => { if (e.isTrusted) interrupt = true; }, { capture: true, signal: listener.signal });
    }
    try {
      const item = await waitFor(() => isForeground() && readPost(reelId), () => !interrupt && dom.postPath(location.href)?.id === reelId);
      if (!isForeground()) return failed('릴스 전송 창을 활성화하지 못했습니다.');
      const native = item && shareButton(item);
      if (!native || openDialogs().length) return failed('원본 릴스와 공유 버튼을 확인할 수 없습니다.');
      const url = location.href;
      const sourceDialogs = [...document.querySelectorAll(ariaModalDialogSelector)].filter(modal => modal.contains(native));
      const original = () => !interrupt && location.href === url && dom.stillMatches(item) && native.isConnected;
      native.click();
      const dialog = await waitFor(onlyOpenDialog, original);
      if (!dialog) return failed('공유창을 열 수 없습니다.');
      const current = () => original() && canInteractWith(dialog, sourceDialogs) && onlyOpenDialog() === dialog;
      const initial = await waitForStableRoster(dialog, current);
      if (!initial || !groupSelectionMatches(initial, []) || hasSelectionOutsideGrid(dialog, initial)) return failed('빈 수신자 선택 목록을 확인할 수 없습니다.');
      const baseline = plainSendBaseline(dialog, initial);
      const selected = [];
      const resolved = [];
      for (const name of names) {
        if (!current()) return failed('공유창 상태가 바뀌었습니다.');
        const first = initial.recipientsByName.get(name);
        const grid = recipientsIn(dialog);
        const row = grid?.recipientsByName.get(name);
        if (!first || !row || !sameRecipient(first, row)) {
          const ambiguous = first === null || row === null;
          held.push({ name, reason: ambiguous ? '같은 표시 이름이 여러 명입니다.' : '공유창에서 이름을 확인하지 못했습니다.' });
          continue;
        }
        const account = person(row.tile);
        const state = selectionState(row.tile);
        if (!account || state !== 'clear') {
          held.push({ name, reason: state === 'disabled-clear' ? '이 계정은 수신자로 선택할 수 없습니다.' : '개별 수신자 또는 선택 상태를 확인하지 못했습니다.' });
          continue;
        }
        if (!groupSelectionMatches(grid, selected, false)) return failed('선택된 수신자 목록이 바뀌었습니다.');
        (checkboxInOption(row.tile) || row.tile).click();
        if (!await waitFor(() => isCheckedIn(recipientsIn(dialog), row), current, 2000)) return failed('수신자 선택을 확인하지 못했습니다.');
        selected.push(row);
        resolved.push({ name, ...account });
      }
      chosen = selected.map(row => row.name);
      if (!chosen.length) return failed('확인된 수신자가 없습니다.');
      const findSend = () => matchingButton(dialog, recipientsIn(dialog), selected, baseline);
      const button = await waitFor(findSend, current, 2500);
      if (!button) return failed('개별 보내기의 선택 인원과 발송 버튼을 확인하지 못했습니다.');
      const approval = await chrome.runtime.sendMessage({ type: 'delivery.authorize', token, reelId, names: chosen, resolved, held });
      if (!approval?.ok) return failed(approval?.error || '예약이 취소되거나 수신자가 변경되었습니다.');
      await waitFor(isForeground, current, 2500);
      if (!isForeground()) return failed('릴스 전송 창을 활성화하지 못했습니다.');
      if (!current() || findSend() !== button) return failed('발송 직전 원본이나 수신자 선택이 바뀌었습니다.');
      clicked = true;
      button.click();
      return { ok: true, status: 'sent', names: chosen, held, reason: '' };
    } catch {
      return failed(clicked ? '전송 버튼을 누르는 중에 오류가 발생했습니다.' : '공유창의 발송 준비가 중단되었습니다.');
    } finally {
      busy = false;
      listener.abort();
    }
  }

  chrome.runtime.onMessage.addListener((message, sender, respond) => {
    if (sender.id !== chrome.runtime.id) return;
    if (message?.type === 'delivery.likes') {
      const routed = () => dom.postPath(location.href)?.id === message.reelId || /^\/reels\/?$/.test(location.pathname);
      waitFor(() => {
        const item = dom.current();
        if (item?.id !== message.reelId || !dom.stillMatches(item)) return null;
        const likes = dom.likes(item);
        return likes === null ? null : { ok: true, likes };
      }, routed, 2500).then(value => respond(value || { ok: false, likes: null }), () => respond({ ok: false, likes: null }));
      return true;
    }
    if (message?.type !== 'delivery.send') return;
    send(message).then(respond, () => respond({ ok: false, error: '공유창 요청을 확인할 수 없습니다.' }));
    return true;
  });
})();
