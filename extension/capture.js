(() => {
  "use strict";
  if (globalThis.reelCaptureInstalled) return;
  globalThis.reelCaptureInstalled = true;

  const dom = globalThis.ReelDOM;
  const delay = ms => new Promise(resolve => setTimeout(resolve, ms));
  const maxAudioSeconds = 12;
  let active = null;

  function waitVisible(job) {
    if (!document.hidden || job.controller.signal.aborted) return Promise.resolve();
    return new Promise(resolve => {
      function finish() {
        if (document.hidden && !job.controller.signal.aborted) return;
        document.removeEventListener('visibilitychange', finish);
        job.controller.signal.removeEventListener('abort', finish);
        resolve();
      }
      document.addEventListener('visibilitychange', finish);
      job.controller.signal.addEventListener('abort', finish);
    });
  }

  function inView(item) {
    const front = dom.current();
    const bounds = item.anchor.getBoundingClientRect();
    const collapsedDetail = item.detail && (!bounds.width || !bounds.height)
      && dom.visibleArea(item.root.getBoundingClientRect()) > 0;
    return !document.hidden && front?.id === item.id && front.anchor === item.anchor
      && dom.stillMatches(item) && (dom.visibleArea(bounds) > 0 || collapsedDetail);
  }

  function playing(item) {
    const video = item.anchor;
    return !video.paused && !video.ended && !video.seeking && video.readyState >= 2
      && dom.visibleArea(video.getBoundingClientRect()) > 0 && inView(item);
  }

  async function waitForReel(job, before) {
    let attempts = 0;
    while (active === job && attempts < 120) {
      if (document.hidden) {
        await waitVisible(job);
        continue;
      }
      const item = dom.current();
      if (item && item.id !== before && dom.stillMatches(item)) return item;
      attempts++;
      await delay(100);
    }
    throw Error(before ? "다음 릴스의 ID를 확인하지 못했습니다." : "화면에서 재생할 릴스를 찾지 못했습니다.");
  }

  function encodeMonoWav(buffer, rate) {
    const samples = Math.min(buffer.length, rate * maxAudioSeconds);
    if (!samples) return null;

    const headerSize = 44;
    const sampleBytes = 2;
    const bytes = new Uint8Array(headerSize + samples * sampleBytes);
    const view = new DataView(bytes.buffer);
    function writeTag(offset, tag) {
      for (let i = 0; i < tag.length; i++) view.setUint8(offset + i, tag.charCodeAt(i));
    }
    writeTag(0, 'RIFF');
    view.setUint32(4, bytes.length - 8, true);
    writeTag(8, 'WAVE');
    writeTag(12, 'fmt ');
    view.setUint32(16, 16, true); // PCM format chunk size
    view.setUint16(20, 1, true); // Linear PCM
    view.setUint16(22, 1, true); // Mono
    view.setUint32(24, rate, true);
    view.setUint32(28, rate * sampleBytes, true);
    view.setUint16(32, sampleBytes, true);
    view.setUint16(34, sampleBytes * 8, true);
    writeTag(36, 'data');
    view.setUint32(40, samples * sampleBytes, true);

    const channels = Array.from({ length: buffer.numberOfChannels }, (_, index) => buffer.getChannelData(index));
    for (let i = 0; i < samples; i++) {
      const mono = channels.reduce((sum, channel) => sum + channel[i], 0) / channels.length;
      const value = Math.min(1, Math.max(-1, mono));
      const sample = Math.round(value * (value < 0 ? 32768 : 32767));
      view.setInt16(headerSize + i * sampleBytes, sample, true);
    }
    let binary = '';
    for (let offset = 0; offset < bytes.length; offset += 8192) {
      binary += String.fromCharCode(...bytes.subarray(offset, offset + 8192));
    }
    return { data: btoa(binary), mimeType: 'audio/wav' };
  }

  // Capture only the decoded element's own audio track. The microphone is never opened.
  function recordPlayback(item) {
    let recorder;
    let stream;
    try {
      const original = item.anchor.srcObject;
      stream = original instanceof MediaStream
        ? new MediaStream(original.getAudioTracks().map(track => track.clone()))
        : item.anchor.captureStream();
      const audioTracks = stream.getAudioTracks().filter(track => track.readyState === 'live');
      if (!audioTracks.length) throw Error();
      recorder = new MediaRecorder(new MediaStream(audioTracks), { mimeType: 'audio/webm;codecs=opus', audioBitsPerSecond: 32000 });
    } catch {
      stream?.getTracks().forEach(track => track.stop());
      return null;
    }

    const chunks = [];
    let stopping = false;
    let keepFinal = false;
    let done;
    const complete = new Promise(resolve => { done = resolve; });
    const events = new AbortController();
    function stop(keepTail) {
      if (stopping) return complete;
      stopping = true;
      keepFinal = keepTail && dom.stillMatches(item);
      events.abort();
      if (recorder.state === 'inactive') done();
      else recorder.stop();
      return complete;
    }
    // Discard the tail on a source/visibility discontinuity. Already delivered
    // chunks belong to the player and immutable reel identity that started it.
    recorder.ondataavailable = event => {
      if (event.data.size && (stopping ? keepFinal : playing(item))) chunks.push(event.data);
      if (!stopping && !playing(item)) stop(false);
    };
    recorder.onstop = () => {
      stream.getTracks().forEach(track => track.stop());
      done();
    };
    recorder.onerror = () => stop(false);
    for (const type of ['pause', 'ended', 'seeking', 'waiting', 'emptied', 'loadstart', 'abort']) {
      item.anchor.addEventListener(type, () => stop(false), { signal: events.signal });
    }
    document.addEventListener('visibilitychange', () => { if (document.hidden) stop(false); }, { signal: events.signal });
    try {
      recorder.start(200);
    } catch {
      events.abort();
      stream.getTracks().forEach(track => track.stop());
      return null;
    }
    return {
      stop,
      async wav() {
        await stop(playing(item));
        if (!chunks.length) return null;
        const blob = new Blob(chunks, { type: recorder.mimeType });
        const rate = 16000;
        const buffer = await new OfflineAudioContext(1, rate, rate).decodeAudioData(await blob.arrayBuffer());
        return encodeMonoWav(buffer, rate);
      }
    };
  }

  function findPanelClose(before, item, opener) {
    const panelId = opener.getAttribute('aria-controls');
    const panel = panelId && document.getElementById(panelId);
    const candidates = [];
    const controls = document.querySelectorAll('button[aria-label],[role=button][aria-label],svg[aria-label]');
    for (const control of controls) {
      if (!/^(?:닫기|close)$/i.test(control.getAttribute('aria-label'))) continue;
      const button = control.closest('button,[role=button]');
      if (!button || before.has(button) || !button.getClientRects().length) continue;
      const container = button.closest('aside,section,[role=dialog]');
      const isComments = container && (/^(?:comments|댓글)$/i.test(container.getAttribute('aria-label') || '')
        || [...container.querySelectorAll('a[href*="/c/"]')].some(link => dom.postPath(link.href)?.id === item.id));
      if (panel?.contains(button) || isComments) candidates.push(button);
    }
    const unique = [...new Set(candidates)];
    return unique.length === 1 ? unique[0] : null;
  }

  function shown(node) {
    return node && !node.closest('[hidden],[aria-hidden=true],[inert]') && node.getClientRects().length
      && getComputedStyle(node).visibility === 'visible';
  }

  function commentsAreOpen(button, item) {
    if (button.matches('[aria-expanded=true],[aria-pressed=true]')) return true;
    const id = button.getAttribute('aria-controls');
    if (id && shown(document.getElementById(id))) return true;
    const foreground = item.anchor.closest('dialog,[role=dialog]');
    const commentsTitle = /^(?:댓글|comments)(?:\s*[\d,.]+\s*개?)?$/i;
    return [...document.querySelectorAll('aside,section,[role=dialog],[role=region],[aria-label],h1,h2,h3,[role=heading]')].some(node => {
      if (node.closest('button,a,[role=button],svg,input') || !shown(node)) return false;
      const article = node.closest('article');
      if (article && !article.contains(item.anchor)) return false;
      if (foreground && node.closest('main') && !foreground.contains(node)) return false;
      const title = node.getAttribute('aria-label') || (node.matches('h1,h2,h3,[role=heading]') ? node.textContent : '');
      if (!commentsTitle.test(title.trim())) return false;
      return !node.matches('h1') || Boolean(node.closest('aside,section,[role=region],[role=dialog]'));
    });
  }

  function openComments(item) {
    const button = dom.commentControl(item.root);
    if (!button || !shown(button) || button.tagName === 'A' || commentsAreOpen(button, item)) return null;
    const existing = new Set([...document.querySelectorAll('button,[role=button]')].filter(el => el.getClientRects().length));
    button.click();
    return () => {
      if (!dom.stillMatches(item)) return;
      const close = findPanelClose(existing, item, button);
      if (close) close.click();
      else if (button.getAttribute('aria-expanded') === 'true') button.click();
    };
  }

  async function capture(job, item) {
    const { sources } = job;
    const video = item.anchor;
    const snapshot = {
      visitId: crypto.randomUUID(), id: item.id, url: 'https://www.instagram.com/reel/' + item.id + '/',
      watchedAt: Date.now(), likes: null, caption: '', comments: [], frames: [], audio: null, notes: []
    };
    const deadline = performance.now() + job.intervalSeconds * 1000;
    const frameLimit = Number(Boolean(sources.frame)) + (sources.extraFrames ? 3 : 0);
    const frameSpacing = Math.max(350, job.intervalSeconds * 1000 / (frameLimit || 1));
    let lastFrameAt = -Infinity;
    let lastFrameAttempt = -Infinity;
    let posterPending = false;
    let poster = null;
    let lastPosition = video.currentTime;
    let captureAudio;
    let audioAttempted = false;
    let openedComments;
    let audioStart = 0;
    let leftView = false;
    let wake;
    function interrupt() {
      leftView = true;
      captureAudio?.stop(false);
      wake?.();
    }
    const onVisibility = () => { if (document.hidden) interrupt(); };
    document.addEventListener('visibilitychange', onVisibility);
    job.controller.signal.addEventListener('abort', interrupt);
    try {
      while (active === job && !leftView && inView(item)) {
        const now = performance.now();
        if (sources.caption) snapshot.caption = dom.caption(item) || snapshot.caption;
        const likes = dom.likes(item);
        if (likes !== null) snapshot.likes = likes;
        if (sources.comments) {
          const comments = dom.comments(item);
          snapshot.comments = [...new Set([...snapshot.comments, ...comments])].slice(0, 12);
          if (!snapshot.comments.length && openedComments === undefined) openedComments = openComments(item);
        }
        const progressed = playing(item) && video.currentTime > lastPosition;
        lastPosition = video.currentTime;
        const representative = sources.frame && !snapshot.frames.length && dom.visibleArea(video.getBoundingClientRect()) > 0;
        if (snapshot.frames.length < frameLimit && (representative || progressed) && now - lastFrameAt >= frameSpacing && now - lastFrameAttempt >= 250) {
          lastFrameAttempt = now;
          const data = dom.frame(item) || (representative && poster);
          if (data && !snapshot.frames.includes(data)) {
            snapshot.frames.push(data);
            lastFrameAt = now;
          } else if (representative && !posterPending && video.poster) {
            posterPending = true;
            dom.posterFrame(item).then(data => { poster = data; }, () => {});
          }
        }
        if (sources.audio && progressed && !audioAttempted) {
          captureAudio = recordPlayback(item);
          audioAttempted = true;
          audioStart = now;
        }
        if (captureAudio && now - audioStart >= maxAudioSeconds * 1000) captureAudio.stop(playing(item));
        if (now >= deadline) break;
        await new Promise(resolve => {
          const timer = setTimeout(resolve, Math.min(160, Math.max(1, deadline - now)));
          wake = () => { clearTimeout(timer); resolve(); };
        });
        wake = null;
      }
    } finally {
      document.removeEventListener('visibilitychange', onVisibility);
      job.controller.signal.removeEventListener('abort', interrupt);
      if (captureAudio) {
        try { snapshot.audio = await captureAudio.wav(); } catch { /* Unsupported or incomplete stream. */ }
      }
      if (openedComments) openedComments();
    }
    if (sources.caption && !snapshot.caption) snapshot.notes.push('캡션을 읽지 못했습니다.');
    if (sources.comments && !snapshot.comments.length) snapshot.notes.push('화면에서 읽은 댓글이 없습니다.');
    if (frameLimit && !snapshot.frames.length) snapshot.notes.push('장면을 캡처할 수 없습니다.');
    if (sources.audio && !snapshot.audio) snapshot.notes.push('재생 구간의 음성을 수집할 수 없습니다.');
    return snapshot;
  }

  function advance(item) {
    if (!dom.stillMatches(item)) return;
    const dialog = item.anchor.closest('dialog,[role=dialog]');
    const main = dialog || document.querySelector('main') || document.body;
    // Reel navigation is sometimes a sibling of main. A generic Next button
    // can also belong to a carousel, a comment panel or an unrelated dialog.
    const dedicated = [];
    const contextual = [];
    for (const el of (dialog || document).querySelectorAll('button,[role=button],a[href]')) {
      if (!shown(el) || el.matches(':disabled,[aria-disabled=true]') || el.closest('dialog,[role=dialog]') !== dialog) continue;
      const article = el.closest('article');
      if (article && !article.contains(item.anchor)) continue;
      const icon = el.querySelector('svg[aria-label],svg title,img[alt]');
      const labels = [el.getAttribute('aria-label'), el.title, icon?.getAttribute('aria-label'), icon?.getAttribute('alt'),
        icon?.matches('title') ? icon.textContent : '', el.innerText].map(label => (label || '').trim());
      if (labels.some(label => /^(?:다음\s*(?:릴스|동영상)(?:로\s*이동)?|(?:(?:go|move|scroll|navigate) to (?:the )?)?next (?:reel|video))$/i.test(label))) {
        dedicated.push(el);
        continue;
      }
      if (!labels.some(label => /^(?:다음|next)$/i.test(label))) continue;
      const target = dom.postPath(el.getAttribute('href'));
      const region = el.closest('nav,[role=navigation],[role=group]');
      const reelNav = /릴스|reels?/i.test(region?.getAttribute('aria-label') || '');
      if (reelNav || (target?.kind === 'reel' && target.id !== item.id)) contextual.push(el);
    }
    const buttons = dedicated.length ? dedicated : contextual;
    if (buttons.length === 1) {
      buttons[0].click();
      return;
    }
    if (dialog || item.detail) throw Error('현재 릴스의 다음 탐색 버튼을 확인하지 못했습니다.');
    const box = item.anchor.getBoundingClientRect();
    const next = [...main.querySelectorAll('video')].map(video => ({ video, rect: video.getBoundingClientRect() }))
      .filter(other => other.rect.top >= box.bottom - 4 && other.rect.height > 70)
      .sort((a, b) => a.rect.top - b.rect.top)[0];
    if (next) {
      next.video.scrollIntoView({ block: 'center', behavior: 'instant' });
      return;
    }
    for (let container = item.root.parentElement; container; container = container.parentElement) {
      if (container.scrollHeight > container.clientHeight + 10 && /auto|scroll/.test(getComputedStyle(container).overflowY)) {
        container.scrollBy({ top: Math.max(box.height, container.clientHeight), behavior: 'instant' });
        return;
      }
    }
    window.scrollBy({ top: innerHeight, behavior: 'instant' });
  }

  async function explore(job) {
    let previous;
    while (active === job) {
      const item = await waitForReel(job, previous);
      if (active !== job) return;
      const snapshot = await capture(job, item);
      if (active !== job) return;
      const ack = await chrome.runtime.sendMessage({ type: 'capture.record', runId: job.runId, snapshot });
      if (!ack?.ok) throw Error(ack?.error || "릴스 자료를 저장하지 못했습니다.");
      if (ack.continue !== true || active !== job) return;
      await waitVisible(job);
      if (active !== job) return;
      if (dom.current()?.id === item.id) advance(item);
      previous = item.id;
    }
  }

  chrome.runtime.onMessage.addListener((message, sender, respond) => {
    if (sender.id !== chrome.runtime.id) return;
    if (message?.type === 'capture.stop') {
      if (active?.runId === message.runId) {
        active.controller.abort();
        active = null;
      }
      respond({ ok: true });
    } else if (message?.type === 'capture.start') {
      if (active?.runId === message.runId) { respond({ ok: true }); return; }
      if (!message.runId || !Number.isFinite(message.intervalSeconds) || message.intervalSeconds <= 0) {
        respond({ ok: false, error: '탐색 설정을 확인하세요.' });
        return;
      }
      active?.controller.abort();
      const job = { runId: message.runId, intervalSeconds: message.intervalSeconds, sources: message.sources || {}, controller: new AbortController() };
      active = job;
      respond({ ok: true });
      explore(job).catch(async error => {
        if (active === job) await chrome.runtime.sendMessage({ type: 'capture.error', runId: job.runId, error: error.message });
      }).catch(() => {}).finally(() => { if (active === job) active = null; });
    }
  });
})();
