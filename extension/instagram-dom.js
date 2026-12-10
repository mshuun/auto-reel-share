// Reel identity and caption extraction adapted from the bundled Instagram summarizer.
(() => {
  "use strict";
  if (globalThis.ReelDOM) return;
  const actionSelector = 'button,[role=button]';
  const commentLinkSelector = 'a[href*="/c/"],a[href*="comment_id="]';
  const captionSelector = '[data-testid="post-caption"],h1';
  const commentIcon = /^(?:댓글(?: 달기)?|comments?|comment on this post)(?:\s+[\d.,만천kKmM]+)?$/i;
  const commentsTitle = /^(?:댓글|Comments)$/i;
  const shareTitle = /^(?:공유(?:하기)?|Share)$/i;
  const reelBindings = new WeakMap();
  const loadedVideoSources = new WeakMap();
  let lastReel;
  function tidy(value) {
    return (value || "").replace(/[\u200b\u2800\ufeff]/g, "").replace(/\s+/g, " ").trim();
  }

  // A comment link carries both the post shortcode and the individual comment ID.
  function postPath(value) {
    if (!value || value.startsWith("#")) return null;
    let url;
    try { url = new URL(value, location.href); } catch { return null; }
    if (url.origin !== location.origin) return null;
    const match = url.pathname.match(/^\/(?:[\w.]+\/)?(p|reel|reels)\/([\w-]+)(?:\/c\/(\d+))?\/?$/);
    if (!match || match[2] === "audio") return null;
    return {
      id: match[2],
      kind: match[1] === "p" ? "post" : "reel",
      comment: match[3] || url.searchParams.get("comment_id"),
    };
  }

  function ownLink(root) {
    for (const link of root.querySelectorAll('a[href*="/p/"],a[href*="/reel/"],a[href*="/reels/"]')) {
      const post = postPath(link.getAttribute("href"));
      if (post && !post.comment) return post;
    }
    return null;
  }

  function identifyPost(route, linked) {
    // A /p/ permalink can refer to the reel identified by the current route.
    if (route?.kind === 'reel' && linked?.id === route.id) return route;
    return linked || route;
  }

  function visibleArea(rect) {
    return Math.max(0, Math.min(innerWidth, rect.right) - Math.max(0, rect.left))
      * Math.max(0, Math.min(innerHeight, rect.bottom) - Math.max(0, rect.top));
  }

  function primaryMedia(root, selector = "video,img", accepts, allowSmall = false) {
    let best = null;
    let bestVisible = -1;
    let bestArea = -1;
    for (const element of root.querySelectorAll(selector)) {
      if (element.closest('[aria-hidden="true"]') || /프로필 사진|profile picture/i.test(element.alt || "")) continue;
      const rect = element.getBoundingClientRect();
      if ((rect.width < 100 || rect.height < 70) && (!allowSmall || !element.getClientRects().length)) continue;
      const visible = visibleArea(rect);
      if (accepts && !accepts(element, visible)) continue;
      const area = rect.width * rect.height;
      const rank = visible - bestVisible || area - bestArea
        || Number(element.tagName === "VIDEO") - Number(best?.tagName === "VIDEO");
      if (rank > 0) {
        best = element;
        bestVisible = visible;
        bestArea = area;
      }
    }
    return best;
  }

  function commentControl(root) {
    const nodes = root.querySelectorAll('svg[aria-label],[role=button][aria-label],button[aria-label]');
    for (const node of nodes) {
      if (commentIcon.test(tidy(node.getAttribute("aria-label")))) {
        const button = node.closest(actionSelector);
        if (button) return button;
      }
    }
    return null;
  }

  function rootForMedia(media, limit) {
    for (let box = media.parentElement; box && limit.contains(box); box = box.parentElement) {
      if (commentControl(box)) return box;
    }
    return null;
  }

  function postArticle(scope, id) {
    return [...scope.querySelectorAll("article")].find(article => ownLink(article)?.id === id);
  }

  function primaryDetail(scope, post) {
    // Keep sibling caption and action columns with the original video. A detail
    // dialog may be a portal outside main, with the feed still mounted behind it.
    const articles = scope.querySelectorAll('article');
    const onlyArticle = articles.length === 1 && !ownLink(articles[0]) ? articles[0] : null;
    const article = postArticle(scope, post.id) || onlyArticle;
    const body = article || scope;
    const control = commentControl(body);
    const belongsToPost = el => {
      const target = postPath(el.closest("a[href]")?.getAttribute("href"));
      return !target || target.id === post.id;
    };
    if ((article || scope.matches('dialog,[role=dialog]')) && body.querySelectorAll('video').length === 1) {
      const media = primaryMedia(body, 'video', belongsToPost, true);
      if (media) return { ...post, root: body, anchor: media, detail: true };
    }
    for (let box = control; box && body.contains(box); box = box.parentElement) {
      const media = primaryMedia(box, "video", belongsToPost) || collapsedDetailMedia(box, control, belongsToPost);
      if (media) return { ...post, root: box, anchor: media, detail: true };
    }
    return null;
  }

  function collapsedDetailMedia(row, control, belongsToPost) {
    const css = getComputedStyle(row);
    if (!css.display.includes("flex") || !css.flexDirection.startsWith("row")) return null;
    const column = [...row.children].find(child => child.contains(control));
    if (!column?.querySelector(captionSelector + ",textarea,a[href*='/c/']")) return null;
    // Instagram can size the media to zero while leaving the caption and actions visible.
    for (const branch of row.children) {
      if (branch === column) continue;
      const media = primaryMedia(branch, "video,img", el => belongsToPost(el) &&
        (el.tagName === "VIDEO" || (el.naturalWidth >= 100 && el.naturalHeight >= 70)), true);
      if (media) return media;
    }
    return null;
  }

  function videoSource(video) {
    const stream = video.srcObject;
    if (stream instanceof MediaStream) return 'stream:' + stream.id + '/' + stream.getTracks().map(track => track.id).sort().join('/');
    if (stream) return stream;
    const declared = video.src;
    const selected = video.currentSrc;
    // Loading a new src can leave the previous resource selected for a moment.
    if (declared && selected && declared !== selected) return undefined;
    return selected || declared || null;
  }

  document.addEventListener("loadeddata", event => {
    if (event.target.tagName === "VIDEO") loadedVideoSources.set(event.target, videoSource(event.target));
  }, true);

  function boundCaption(binding) {
    return binding.lastDomCaption === binding.previousCaption ? "" : binding.lastDomCaption;
  }

  function bindReel(item, route, linked, verifiedDialog = false) {
    if (route && linked && route.id !== linked.id) return null;
    const { id, root, anchor: video } = item;
    const source = videoSource(video);
    if (source === undefined) return null;
    const previous = reelBindings.get(root);
    if (!linked && !verifiedDialog && lastReel?.id === id && lastReel.root !== root
        && (!source || source !== lastReel.source)) return null;

    // A recycled player can change either its route or its media first. Compare
    // both against the last confirmed pair, and never commit a half-transition.
    if (previous?.source) {
      const sameResource = previous.source === source;
      if ((previous.id === id && !sameResource)
          || (previous.id !== id && (!source || (sameResource && previous.video === video)))) {
        return null;
      }
    }
    if (!previous || previous.id !== id || previous.video !== video || previous.source !== source) {
      const poster = video.poster;
      const changedId = previous && previous.id !== id;
      const excludedPoster = changedId ? previous.poster : previous?.excludedPoster;
      const reusedVideo = previous?.video === video && previous.source && previous.source !== source;
      const binding = { id, root, video, source, poster, excludedPoster, reusedVideo, lastDomCaption: domCaption(item),
        previousCaption: changedId ? previous.lastDomCaption : previous?.previousCaption };
      reelBindings.set(root, binding);
    }
    lastReel = reelBindings.get(root);
    return { ...item, reelBinding: lastReel };
  }

  function activeReel(route) {
    const main = document.querySelector("main") || document.body;
    const video = primaryMedia(main, "video", (_element, visible) => visible > 0);
    if (!video) return null;
    const root = rootForMedia(video, main);
    if (!root || root.querySelectorAll("video").length !== 1) return null;
    const linked = ownLink(root);
    const post = identifyPost(route, linked);
    if (!post || post.kind !== "reel") return null;
    return bindReel({ ...post, root, anchor: video }, route, linked);
  }

  function dialogTitle(dialog) {
    const labelledBy = dialog.getAttribute('aria-labelledby');
    const label = dialog.getAttribute('aria-label') || (labelledBy && labelledBy.split(/\s+/)
      .map(id => document.getElementById(id)?.textContent || '').join(' '));
    if (label) return label.trim();
    // A post can contain its own comments sidebar and "Comments" heading.
    return dialog.querySelector('video') ? '' : (dialog.querySelector('h2,[role=heading]')?.textContent || '').trim();
  }

  function isCommentsPortal(dialog) {
    if (dialog.querySelector('video')) return false;
    const firstLine = (dialog.innerText || '').trimStart().split('\n', 1)[0].trim();
    if (!commentsTitle.test(firstLine)) return false;
    // The portal has no accessible name or semantic heading in the Reels feed.
    // Instagram marks the card's comment button expanded before rows arrive.
    const expanded = document.querySelectorAll('button[aria-expanded=true],[role=button][aria-expanded=true]');
    for (const button of expanded) {
      if (dialog.contains(button) || !isDisplayed(button)) continue;
      const labels = [button, ...button.querySelectorAll('[aria-label]')];
      if (labels.some(el => commentIcon.test(tidy(el.getAttribute('aria-label'))))) return true;
    }
    const id = postPath(location.href)?.id || lastReel?.id;
    return id && [...dialog.querySelectorAll(commentLinkSelector)].some(link => postPath(link.href)?.id === id);
  }

  function frontDetailDialog(includePending = false) {
    const dialogs = [...document.querySelectorAll('dialog[open],[role=dialog]')].reverse();
    return dialogs.find(dialog => {
      if (!isDisplayed(dialog) || getComputedStyle(dialog).visibility !== 'visible') return false;
      const title = dialogTitle(dialog);
      if (commentsTitle.test(title) || isCommentsPortal(dialog)) return false;
      if (shareTitle.test(title)) return includePending;
      // A new detail route may precede both its video and permalink. Starting
      // from the obscured feed during that interval could bind it to the new ID.
      // Existing send operations may keep their binding while Share is mounting.
      return includePending || dialog.querySelector('video') && (ownLink(dialog) || commentControl(dialog));
    });
  }

  function current() {
    const route = postPath(location.href);
    const dialog = frontDetailDialog(true);
    if (dialog && shareTitle.test(dialogTitle(dialog))) return null;
    if (!dialog && /^\/reels(?:\/|$)/.test(location.pathname)) return activeReel(route);
    const modalLink = dialog && ownLink(dialog);
    const post = identifyPost(route, modalLink);
    if (post?.kind !== 'reel' || (route && route.id !== post.id)) return null;
    // Without a local permalink, only trust an identified post in the front
    // dialog. A background binding from the same route cannot identify it.
    const verifiedDialog = dialog && dialog.querySelectorAll('video').length === 1 && commentControl(dialog);
    if (dialog && !modalLink && !verifiedDialog) return null;
    const scope = dialog || document.querySelector('main') || document.body;
    const item = primaryDetail(scope, post);
    if (!item || item.anchor.tagName !== "VIDEO" || item.root.querySelectorAll("video").length !== 1) return null;
    return bindReel(item, route, ownLink(item.root), Boolean(verifiedDialog));
  }

  function stillMatches(item) {
    if (!item) return false;
    if (!item.root.isConnected || !item.root.contains(item.anchor)) return false;
    const front = frontDetailDialog();
    if (front && !front.contains(item.anchor)) return false;
    if (item.reelBinding) {
      const route = postPath(location.href);
      const linked = ownLink(item.root);
      return (linked || route)?.id === item.id && (!route || route.id === item.id)
        && reelBindings.get(item.root) === item.reelBinding
        && videoSource(item.anchor) === item.reelBinding.source;
    }
    if (item.detail) return (postPath(location.href) || ownLink(item.root))?.id === item.id;
    return ownLink(item.root)?.id === item.id;
  }

  function contentText(node) {
    if (!node) return "";
    return tidy(node.innerText || node.textContent).slice(0, 5000);
  }

  function captionCandidate(node) {
    if (!node || !isDisplayed(node) || node.closest('a,button,[role=button],nav,aside,[role=listitem]')
        || node.querySelector('button,[role=button],time,svg,img,video')) return '';
    const value = contentText(node);
    if (!value || /^(?:[·•]|및|팔로우|팔로잉|팔로우 요청됨|좋아요|좋아요 취소|댓글(?: 달기)?|공유(?:하기)?|더 보기|번역 보기|원문 보기|follow(?:ing)?|requested|like|unlike|comments?|share|see (?:more|translation|original)|more)$/i.test(value)
        || /^(?:좋아요\s*)?[\d.,]+\s*[천만억kmb]?\s*(?:개|명|회|likes?|views?)?$/i.test(value)) return '';
    return value;
  }

  function expandableCaption(authors, root) {
    // On the Reels feed the caption itself is a clickable expansion control.
    // Its presentation wrapper directly follows the author's row. Allow links
    // and line breaks inside this one button, including hashtags and mentions.
    for (const author of authors) {
      if (author.closest('div[role=presentation] [role=button]')) continue;
      for (let row = author; row && row !== root && root.contains(row); row = row.parentElement) {
        const wrapper = row.nextElementSibling;
        if (!wrapper?.matches('div[role=presentation]')) continue;
        const button = wrapper.querySelector(':scope > div[role=button][tabindex="0"]:not([aria-disabled=true])');
        if (!button || !isDisplayed(button) || button.querySelector('video,time,svg')) continue;
        const body = button.querySelector('div[dir=auto]');
        if (!body || body.closest('[role=button]') !== button) continue;
        const value = contentText(body);
        if (value && !/^(?:번역(?:문)? 보기|원문 보기|see (?:translation|original))$/i.test(value)) return value;
      }
    }
    return '';
  }

  // On current detail pages the author's time and account share a header.
  // The next sibling of that header is the complete caption (including hashtags).
  function detailCaption(root) {
    const explicit = contentText(root.querySelector(captionSelector));
    if (explicit) return explicit;
    for (const time of root.querySelectorAll("time")) {
      const timeLink = time.closest("a[href]");
      if (postPath(timeLink?.getAttribute("href"))?.comment) continue;
      let header = time.parentElement;
      while (header && header !== root && header.querySelectorAll("time").length === 1) {
        const next = header.nextElementSibling;
        if (next && header.querySelector('a[href]')
            && !next.querySelector("time,button,[role=button],img,video")
            && !next.matches('a,button,[role=button]') && (next.tagName === "SPAN" || next.hasAttribute("dir"))) {
          const value = captionCandidate(next);
          if (value) return value;
        }
        header = header.parentElement;
      }
    }
    return "";
  }


  function caption(item) {
    if (!stillMatches(item)) return "";
    const binding = item.reelBinding;
    binding.lastDomCaption = domCaption(item);
    return boundCaption(binding);
  }

  function domCaption(item) {
    if (item.detail) {
      const full = detailCaption(item.root);
      if (full) return full;
    }
    const explicit = item.root.querySelector(captionSelector);
    if (explicit) return contentText(explicit);
    const authors = [...item.root.querySelectorAll('a[href]')].filter(link =>
      link.origin === location.origin && /^\/[\w.]+(?:\/reels)?\/?$/.test(link.pathname) && isDisplayed(link));
    const expanded = expandableCaption(authors, item.root);
    if (expanded) return expanded;
    const more = [...item.root.querySelectorAll(actionSelector)].find(button => /^(?:더 보기|more|see more)$/i.test(contentText(button)));
    if (more) {
      const body = more.parentElement?.previousElementSibling;
      const text = captionCandidate(body);
      if (text) return text;
    }
    // Short captions are in the same block as the author's profile link.
    for (const author of authors.reverse()) {
      let child = author;
      for (let i = 0; i < 5 && child?.parentElement !== item.root; i++, child = child?.parentElement) {
        const sibling = child?.nextElementSibling;
        if (!sibling || sibling.querySelector("time,svg,button,[role=button],img,video") || sibling.matches("a,button,[role=button]")) continue;
        const val = captionCandidate(sibling);
        if (val) return val;
      }
    }
    for (const entry of item.root.querySelectorAll('div[dir="auto"]')) {
      if (entry.querySelector('[dir="auto"],a[href]:not([href*="/tags/"])')) continue;
      const text = captionCandidate(entry);
      if (text) return text;
    }
    return "";
  }

  function commentText(link, root) {
    // The smallest ancestor containing author and timestamp is the row header.
    // Its sibling contains only the comment, including @mentions and emoji.
    for (let node = link.parentElement; node && node !== root; node = node.parentElement) {
      if (node.querySelectorAll("time").length > 1) break;
      if (![...node.querySelectorAll("a[href]")].some(a => a !== link && !a.contains(link))) continue;
      const sibling = node.nextElementSibling;
      if (sibling && !sibling.matches("button,[role=button]") && !sibling.querySelector("time,button,[role=button]")) {
        const result = contentText(sibling);
        if (result) return result.slice(0, 600);
      }
      break;
    }
    const row = link.closest('li,[role=listitem]');
    if (!row || row.querySelectorAll("time").length > 1) return "";
    const body = row.querySelector('[data-testid="comment-text"]') || [...row.querySelectorAll('span[dir=auto]')].find(el =>
      !el.closest("a,button,[role=button]") && !el.querySelector("a,time,button,[role=button],span[dir=auto]"));
    return contentText(body).slice(0, 600);
  }

  function isDisplayed(node) {
    return !node.closest('[hidden],[aria-hidden="true"]') && node.getClientRects().length > 0;
  }

  function collect(root, id, max, results = new Map()) {
    for (const link of root.querySelectorAll(commentLinkSelector)) {
      const target = postPath(link.getAttribute("href"));
      if (target?.id !== id || !target.comment || results.has(target.comment) || !isDisplayed(link)) continue;
      const text = commentText(link, root);
      if (text) results.set(target.comment, text);
      if (results.size >= max) break;
    }
    return results;
  }

  function draw(media) {
    const width = media.videoWidth || media.naturalWidth;
    const height = media.videoHeight || media.naturalHeight;
    if (!width || !height) return null;
    const scale = Math.min(1, 768 / Math.max(width, height));
    const canvas = document.createElement("canvas");
    canvas.width = Math.max(1, Math.round(width * scale));
    canvas.height = Math.max(1, Math.round(height * scale));
    const context = canvas.getContext("2d", { alpha: false });
    if (!context) return null;
    try {
      context.drawImage(media, 0, 0, canvas.width, canvas.height);
      const data = canvas.toDataURL("image/jpeg", 0.76);
      return data.startsWith("data:image/jpeg;base64,") ? data : null;
    } catch { return null; }
  }

  function frame(item) {
    if (!stillMatches(item) || item.anchor.readyState < 2) return null;
    const binding = item.reelBinding;
    if (binding.reusedVideo && loadedVideoSources.get(item.anchor) !== binding.source) return null;
    return draw(item.anchor);
  }

  async function posterFrame(item) {
    if (!stillMatches(item)) return null;
    const url = item.anchor.poster;
    const binding = item.reelBinding;
    if (!url || url === binding.excludedPoster || (binding.poster && binding.poster !== binding.excludedPoster && binding.poster !== url)
        || !/^(?:https:|data:image\/)/i.test(url)) return null;
    binding.poster = url;
    const image = new Image();
    image.crossOrigin = 'anonymous';
    const loaded = await new Promise(resolve => {
      const timer = setTimeout(() => resolve(false), 1600);
      image.onload = () => { clearTimeout(timer); resolve(true); };
      image.onerror = () => { clearTimeout(timer); resolve(false); };
      image.src = url;
    });
    return loaded && stillMatches(item) && item.anchor.poster === url ? draw(image) : null;
  }

  const likeCountPattern = /^(?:좋아요\s*)?(\d+(?:,\d{3})*(?:\.\d+)?)([천만억kmb]?)\s*(?:개|likes?)?$/i;
  const likeUnits = { '': 1, k: 1000, m: 1e6, b: 1e9, 천: 1000, 만: 1e4, 억: 1e8 };

  function parseLikes(value) {
    const match = tidy(value).match(likeCountPattern);
    if (!match) return null;
    const likes = Math.round(Number(match[1].replaceAll(',', '')) * likeUnits[match[2].toLowerCase()]);
    return Number.isSafeInteger(likes) ? likes : null;
  }

  const likeLabel = /^(?:좋아요(?: 취소)?|Like|Unlike)$/i;

  function readLikeCount(node) {
    if (!node || !isDisplayed(node) || getComputedStyle(node).visibility !== 'visible') return null;
    return parseLikes(node.innerText) ?? parseLikes(node.getAttribute('aria-label'));
  }

  function pairedLikeCount(action, root) {
    // The heart and number are separate buttons. Follow the heart's single-child
    // wrappers up to the first branch, staying inside this reel's action group.
    let branch = action;
    while (branch !== root && branch.parentElement.children.length === 1) branch = branch.parentElement;
    if (branch === root) return null;
    const counter = branch.nextElementSibling;
    if (!counter || counter.matches('svg,img') || counter.querySelector('svg,img,video,time')) return null;
    if (counter.closest('a[href]:not([href*="/liked_by"])') || counter.querySelector('a[href]:not([href*="/liked_by"])')) return null;
    // A hidden counter can leave the next action (such as Comments) beside the heart.
    for (const named of [counter, ...counter.querySelectorAll('[aria-label]')]) {
      const label = named.getAttribute('aria-label');
      if (label && !likeLabel.test(label) && parseLikes(label) === null) return null;
    }
    return readLikeCount(counter);
  }

  function likes(item) {
    if (!stillMatches(item)) return null;
    const root = item.root;
    for (const explicit of root.querySelectorAll('[data-testid="like-count"],a[href$="/liked_by/"],a[href$="/liked_by"]')) {
      const count = readLikeCount(explicit);
      if (count !== null) return count;
    }
    const label = [...root.querySelectorAll('[aria-label]')]
      .find(el => likeLabel.test(el.getAttribute('aria-label')) && el.closest(actionSelector) && isDisplayed(el));
    const action = label?.closest(actionSelector);
    return action && root.contains(action) ? readLikeCount(action) ?? pairedLikeCount(action, root) : null;
  }

  function comments(item) {
    return stillMatches(item) ? [...collect(document.body, item.id, 12).values()] : [];
  }

  globalThis.ReelDOM = Object.freeze({ current, stillMatches, caption, frame, posterFrame, likes, parseLikes, comments, commentControl, postPath, visibleArea });
})();
