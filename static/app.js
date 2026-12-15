(function () {
  'use strict';

  // ---------- vendor 按需加载 ----------
  // 首屏只加载 app.js：没有公式或图表的页面不再为 KaTeX / Mermaid 付下载与解析成本。
  // CSP 只允许带本次响应 nonce 的脚本，因此动态插入的标签必须继承该 nonce。
  var scriptNonce = (document.currentScript && document.currentScript.nonce) || '';
  // 版本段从自身 src 推导，不写死在脚本文本里：外壳的 <script src> 换成哪个版本，
  // 这里就跟着换，外置覆盖时 HTML 与脚本仍然同源（版本段是缓存键，脚本不写死它）。
  var staticBase = (function () {
    var src = (document.currentScript && document.currentScript.src) || '';
    var cut = src.indexOf('/static/');
    if (cut === -1) return '/static';
    var path = src.slice(cut);
    var slash = path.lastIndexOf('/');
    return slash <= '/static'.length ? '/static' : path.slice(0, slash);
  })();
  function staticURL(relative) {
    return staticBase + '/' + relative;
  }
  var vendorPromises = {};
  function loadVendor(src) {
    if (!vendorPromises[src]) {
      vendorPromises[src] = new Promise(function (resolve, reject) {
        var script = document.createElement('script');
        var settled = false;
        // Only stop *waiting* for a stalled request. The node stays in the DOM:
        // removing it does not cancel the download, and a late load must still
        // define the global and let a later render retry. 3 minutes covers
        // mermaid (5.5 MB) on a 256 KB/s link, where 15 s used to give up while
        // the browser kept downloading and mermaid auto-rendered with the wrong
        // theme.
        var timer = setTimeout(function () { fail('timed out loading'); }, 180000);
        function fail(reason) {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          delete vendorPromises[src];
          reject(new Error(reason + ' ' + src));
        }
        script.src = src;
        script.async = true;
        if (scriptNonce) script.nonce = scriptNonce;
        script.onload = function () {
          // A late load after the timeout still counts: keep future callers from
          // downloading the same file again.
          if (settled) { vendorPromises[src] = Promise.resolve(); return; }
          settled = true; clearTimeout(timer); resolve();
        };
        script.onerror = function () { fail('failed to load'); };
        document.head.appendChild(script);
      });
    }
    return vendorPromises[src];
  }

  // ---------- 主题 ----------
  var saved = localStorage.getItem('rv-theme');
  if (saved === 'dark' || saved === 'light') {
    document.documentElement.dataset.theme = saved;
  } else {
    var prefersDark = window.matchMedia && window.matchMedia('(prefers-color-scheme: dark)').matches;
    document.documentElement.dataset.theme = prefersDark ? 'dark' : 'light';
  }
  function updateThemeLabel() {
    var btn = document.getElementById('themeBtn');
    if (!btn) return;
    var label = document.documentElement.dataset.theme === 'dark' ? '切换到日间模式' : '切换到夜间模式';
    btn.setAttribute('aria-label', label);
    btn.title = label;
  }
  updateThemeLabel();
  document.getElementById('themeBtn')?.addEventListener('click', function () {
    var cur = document.documentElement.dataset.theme;
    var next = cur === 'dark' ? 'light' : 'dark';
    document.documentElement.dataset.theme = next;
    localStorage.setItem('rv-theme', next);
    updateThemeLabel();
  });

  // 验证文档默认隐藏；开关在侧栏内，状态文字给出即时反馈。
  var verifyToggle = document.getElementById('showVerify');
  var verifyStatus = document.getElementById('verifyStatus');
  var showVerify = localStorage.getItem('rv-show-verify') === '1';
  var verifyCount = Number((document.body && document.body.dataset.rvVerifyCount) || 0) || 0;
  function updateVerifyStatus() {
    if (!verifyStatus) return;
    verifyStatus.textContent = (showVerify ? '已显示 ' : '已隐藏 ') + verifyCount + ' 篇验证稿';
  }
  if (verifyToggle) verifyToggle.checked = showVerify;
  updateVerifyStatus();
  verifyToggle?.addEventListener('change', function () {
    showVerify = verifyToggle.checked;
    localStorage.setItem('rv-show-verify', showVerify ? '1' : '0');
    updateVerifyStatus();
    loadSidebar();
    if (input && input.value.trim()) input.dispatchEvent(new Event('input'));
  });

  // ---------- 文档信息（frontmatter 元数据） ----------
  // 默认展开；读者收起后记在本地，跨页面生效。实时刷新会替换内容节点，
  // 所以每次 initializeArticle() 都重新绑定新节点。
  function setupMetadata() {
    document.querySelectorAll('.content details.note-meta').forEach(function (box) {
      if (box.dataset.rvMetaBound === '1') return;
      box.dataset.rvMetaBound = '1';
      // 先套用偏好再挂监听：程序化改 open 也会触发 toggle，
      // 顺序反了会把默认值写回本地存储。
      box.open = localStorage.getItem('rv-show-meta') !== '0';
      // 解析期 open 属性本身也会排一次 toggle 事件；只有读者真的点过摘要
      // 才写偏好，否则首次访问就会莫名写下一个 "1"。
      var userToggled = false;
      var summary = box.querySelector('summary');
      if (summary) summary.addEventListener('click', function () { userToggled = true; });
      box.addEventListener('toggle', function () {
        if (!userToggled) return;
        localStorage.setItem('rv-show-meta', box.open ? '1' : '0');
      });
    });
  }

  // ---------- 侧边栏 ----------
  var sidebar = document.getElementById('sidebar');
  var sidebarTree = document.getElementById('sidebarTree');
  var sidebarHidden = localStorage.getItem('rv-sidebar') === '1';
  var leftBtn = document.getElementById('leftBtn');
  function syncBoth() {
    var leftOpen = sidebar && !sidebar.classList.contains('hidden');
    var rightOpen = outline && !outline.hidden;
    document.body.classList.toggle('both', !!(leftOpen && rightOpen));
  }
  function setSidebar(hidden) {
    if (!sidebar) return;
    sidebar.classList.toggle('hidden', hidden);
    if (leftBtn) leftBtn.setAttribute('aria-expanded', String(!hidden));
    localStorage.setItem('rv-sidebar', hidden ? '1' : '0');
    syncBoth();
  }
  setSidebar(sidebarHidden);
  leftBtn?.addEventListener('click', function () {
    if (sidebar) setSidebar(!sidebar.classList.contains('hidden'));
  });

  var pointerInteractions = new Map();
  document.addEventListener('pointerdown', function (event) { pointerInteractions.set(event.pointerId, event.target); });
  document.addEventListener('pointerup', endPointerInteraction);
  document.addEventListener('pointercancel', endPointerInteraction);
  window.addEventListener('blur', function () {
    pointerInteractions.clear();
    setTimeout(retryDeferredUpdates, 0);
  });
  function endPointerInteraction(event) {
    pointerInteractions.delete(event.pointerId);
    setTimeout(retryDeferredUpdates, 0);
  }
  function interactionIn(root) {
    if (Array.from(pointerInteractions.values()).some(function (target) { return root.contains(target); })) return true;
    if (root.contains(document.activeElement)) return true;
    var selection = window.getSelection();
    if (!selection || selection.isCollapsed) return false;
    for (var i = 0; i < selection.rangeCount; i++) {
      if (selection.getRangeAt(i).intersectsNode(root)) return true;
    }
    return false;
  }

  function boundedRequest(url, options, read, controller) {
    var timer;
    var timeout = new Promise(function (_, reject) {
      timer = setTimeout(function () {
        controller.abort();
        reject(new Error('request timed out'));
      }, 10000);
    });
    options.signal = controller.signal;
    return Promise.race([fetch(url, options).then(read), timeout]).finally(function () { clearTimeout(timer); });
  }

  var deferredSidebar = null;
  var sidebarRequest = 0;
  var sidebarController = null;
  var sidebarNeedsRetry = true;
  function loadSidebar() {
    if (!sidebar || !sidebarTree) return;
    var request = ++sidebarRequest;
    if (sidebarController) sidebarController.abort();
    sidebarController = new AbortController();
    deferredSidebar = null;
    // A retry is needed only after this request fails, not while it is pending.
    sidebarNeedsRetry = false;
    boundedRequest('/api/sidebar?show_verify=' + showVerify, { cache: 'no-store' }, function (r) {
      if (!r.ok) throw new Error('sidebar request failed');
      return r.json();
    }, sidebarController).then(function (cats) {
      if (request !== sidebarRequest) return;
      var cur;
      try {
        cur = location.pathname === '/note'
          ? (new URLSearchParams(location.search).get('id') || '')
          : decodeURIComponent(location.pathname).replace(/^\//, '');
      } catch (_) { cur = ''; }
      var html = '';
      cats.forEach(function (cat) {
        // 最近更新：跨分类平铺入口，不建目录树，也不替代分类树
        if (cat.recent) {
          var recentHasCurrent = cat.items.some(function (it) { return it.id === cur; });
          html += '<details class="tree-cat tree-recent" data-tree-key="_recent"' + (recentHasCurrent ? ' open' : '') + '>';
          html += '<summary>' + esc(cat.label) + ' <span class="tree-count">' + cat.items.length + '</span></summary>';
          cat.items.forEach(function (it) {
            var active = it.id === cur ? ' active' : '';
            html += '<a class="tree-leaf' + active + '" href="' + esc(it.url) + '">' + esc(it.title) + '</a>';
          });
          html += '</details>';
          return;
        }
        // 平铺项（根目录文件，如知识库概览）：直接作为顶级链接，不套分类树
        if (cat.flat) {
          cat.items.forEach(function (it) {
            var active = it.id === cur ? ' active' : '';
            html += '<a class="tree-flat' + active + '" href="' + it.url + '">' + esc(it.label || it.title) + '</a>';
          });
          return;
        }
        // 顶层分类：默认折叠（details 不带 open），当前页所在分类自动展开
        var hasCurrent = cat.items.some(function (it) { return it.id === cur; });
        html += '<details class="tree-cat" data-tree-key="' + esc(cat.key) + '"' + (hasCurrent ? ' open' : '') + '>';
        html += '<summary>' + esc(cat.label) + ' <span class="tree-count">' + cat.items.length + '</span></summary>';
        // 保留每一级真实目录，而不是把路径压成一个标签。
        var tree = { dirs: new Map(), items: [] };
        cat.items.forEach(function (it) {
          var node = tree;
          it.id.split('/').slice(1, -1).forEach(function (part) {
            if (!node.dirs.has(part)) node.dirs.set(part, { dirs: new Map(), items: [] });
            node = node.dirs.get(part);
          });
          node.items.push(it);
        });
        function renderTree(node, path) {
          var result = '';
          node.items.forEach(function (it) {
            var active = it.id === cur ? ' active' : '';
            result += '<a class="tree-leaf' + active + '" href="' + esc(it.url) + '">' + esc(it.title) + '</a>';
          });
          node.dirs.forEach(function (child, name) {
            var childPath = path + '/' + name;
            var containsCurrent = cur.startsWith(childPath + '/');
            result += '<details class="tree-sub" data-tree-key="' + esc(childPath) + '"' + (containsCurrent ? ' open' : '') + '><summary>' + esc(name) + '</summary>';
            result += renderTree(child, childPath) + '</details>';
          });
          return result;
        }
        html += renderTree(tree, cat.key);
        html += '</details>';
      });
      deferredSidebar = html;
      applySidebar();
      sidebarNeedsRetry = false;
    }).catch(function () {
      if (request === sidebarRequest) sidebarNeedsRetry = true;
    });
  }
  function applySidebar() {
      // Only tree interaction should defer a rebuild: the tools area now holds
      // the verify toggle, whose focus would otherwise block updates forever.
      if (!sidebarTree || deferredSidebar === null || interactionIn(sidebarTree)) return;
      var html = deferredSidebar;
      deferredSidebar = null;
      sidebarTree.innerHTML = html;
      // 保存展开状态
      var saved;
      try { saved = JSON.parse(localStorage.getItem('rv-tree-paths') || '{}'); }
      catch (_) { saved = {}; }
      sidebarTree.querySelectorAll('details').forEach(function (d) {
        var key = d.dataset.treeKey;
        if (Object.prototype.hasOwnProperty.call(saved, key) && typeof saved[key] === 'boolean') d.open = saved[key];
        d.addEventListener('toggle', function () {
          saved[key] = d.open;
          localStorage.setItem('rv-tree-paths', JSON.stringify(saved));
        });
      });
  }
  loadSidebar();

  // 仅在索引版本改变时刷新，避免反复重建侧栏 DOM。
  // 页面外壳内嵌渲染时的实例与版本号，首次轮询即可比对真实值，
  // 不再因为 seenRevision === null 重复拉取侧栏和正文。
  var boot = document.body ? document.body.dataset : null;
  var bootRevision = boot ? Number(boot.rvRevision) : NaN;
  var seenRevision = Number.isFinite(bootRevision) ? bootRevision : null;
  var seenInstance = boot && boot.rvInstance ? boot.rvInstance : null;
  var revisionPending = false;
  // The sidebar toggle's count changes when verification files are added or
  // removed; the status poll carries the fresh number.
  function applyVerifyCount(status) {
    if (!status || typeof status.verify !== 'number') return;
    // aria-live regions should only fire when the number really changed.
    if (status.verify === verifyCount) return;
    // 0 与 >0 的跨越会整块增删侧栏工具区：结构由服务端渲染，这里整页刷新一次，
    // 不在前端复制一份标记。
    var hadTools = verifyCount > 0;
    verifyCount = status.verify;
    document.body.dataset.rvVerifyCount = String(verifyCount);
    if (hadTools !== (verifyCount > 0)) { location.reload(); return; }
    updateVerifyStatus();
  }
  function refreshSearch() {
    // Only a visible search box has to follow index revisions: a closed dialog
    // re-runs its query on the next open, and re-dispatching here would rebuild
    // the result list (and drop the focused hit) behind the user's back.
    if (!modal || !modal.open || !input || !input.value.trim()) return;
    searchRefresh = true;
    input.dispatchEvent(new Event('input'));
  }
  function pollRevision() {
    if (document.hidden || revisionPending) return;
    revisionPending = true;
    boundedRequest('/api/status', { cache: 'no-store', priority: 'low' }, function (r) {
      if (!r.ok) throw new Error('status request failed');
      return r.json();
    }, new AbortController()).then(function (status) {
      var changed = seenRevision === null || status.instance !== seenInstance || status.revision !== seenRevision;
      if (changed) refreshArticle(status.instance, status.revision);
      else if (articleNeedsRetry) refreshArticle(status.instance, status.revision);
      if (changed || sidebarNeedsRetry) {
        loadSidebar();
        refreshSearch();
      }
      applyVerifyCount(status);
      seenRevision = status.revision;
      seenInstance = status.instance;
    }).catch(function () {
      // On reconnection the server may be a new process with the same counter.
      seenRevision = null;
    }).finally(function () { revisionPending = false; });
  }
  pollRevision();
  setInterval(pollRevision, 1000);
  document.addEventListener('visibilitychange', function () { if (!document.hidden) pollRevision(); });

  function esc(s) {
    return String(s).replace(/[&<>"']/g, function (c) {
      return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c];
    });
  }

  // ---------- 文章大纲 ----------
  var outline = document.getElementById('outline');
  var rightBtn = document.getElementById('rightBtn');
  function setOutline(open) {
    if (!outline) return;
    outline.hidden = !open;
    if (rightBtn) rightBtn.setAttribute('aria-expanded', String(open));
    localStorage.setItem('rv-outline', open ? '1' : '0');
    syncBoth();
  }
  function buildOutline() {
    if (!outline || !rightBtn) return;
    // HTML 笔记的大纲由服务端从静态标题渲染；不透明源 iframe 里的 DOM 外壳读不到。
    if (currentHtmlFrame()) { bindHtmlOutline(); return; }
    outline.replaceChildren();
    var headings = document.querySelectorAll('.content h2, .content h3, .content h4');
    var nav = document.createElement('nav');
    headings.forEach(function (heading, index) {
      if (!heading.hasAttribute('id')) {
        var id = 'rv-heading-' + index;
        while (document.getElementById(id)) id += '-';
        heading.id = id;
      }
      var link = document.createElement('a');
      link.href = '#' + encodeURIComponent(heading.id);
      link.textContent = heading.textContent;
      link.dataset.level = heading.tagName;
      nav.appendChild(link);
    });
    outline.appendChild(nav);
  }
  if (outline && rightBtn) {
    setOutline(localStorage.getItem('rv-outline') === '1');
    rightBtn.addEventListener('click', function () { setOutline(outline.hidden); });
  }

  // ---------- 纯阅读 ----------
  var focusBtn = document.getElementById('focusBtn');
  var exitFocus = document.getElementById('exitFocus');
  var focusPrior = null;
  var focusScroll = 0;
  function setFocus(on) {
    if (on === document.body.classList.contains('focus')) return;
    var contentEl = document.querySelector('.content');
    if (on) {
      focusPrior = {
        sidebarHidden: sidebar ? sidebar.classList.contains('hidden') : false,
        outlineHidden: outline ? outline.hidden : true
      };
      focusScroll = contentEl ? contentEl.scrollTop : 0;
      document.body.classList.add('focus');
      if (focusBtn) focusBtn.setAttribute('aria-pressed', 'true');
      if (exitFocus) exitFocus.focus();
    } else {
      document.body.classList.remove('focus');
      if (focusPrior) {
        if (sidebar) setSidebar(focusPrior.sidebarHidden);
        if (outline) setOutline(!focusPrior.outlineHidden);
      }
      if (contentEl) contentEl.scrollTop = focusScroll;
      if (focusBtn) {
        focusBtn.setAttribute('aria-pressed', 'false');
        focusBtn.focus();
      }
    }
  }
  focusBtn?.addEventListener('click', function () { setFocus(!document.body.classList.contains('focus')); });
  exitFocus?.addEventListener('click', function () { setFocus(false); });

  // ---------- 代码块复制 ----------
  function setupCopyButtons() {
  document.querySelectorAll('.content pre').forEach(function (pre) {
    var button = document.createElement('button');
    var status = document.createElement('span');
    var container = document.createElement('div');
    container.className = 'code-copy-container';
    button.type = 'button';
    button.textContent = '复制代码';
    status.setAttribute('role', 'status');
    status.className = 'copy-status';
    pre.parentNode.insertBefore(container, pre);
    container.appendChild(button);
    container.appendChild(status);
    container.appendChild(pre);
    var feedbackTimer;
    button.addEventListener('click', function () {
      clearTimeout(feedbackTimer);
      // syntect 输出是 pre/span，而未高亮块可能包含 code；textContent 保留代码空白。
      var text = pre.textContent;
      var promise = navigator.clipboard && navigator.clipboard.writeText
        ? navigator.clipboard.writeText(text)
        : Promise.reject(new Error('Clipboard unavailable'));
      promise.then(function () { status.textContent = '已复制'; }, function () { status.textContent = '复制失败，请手动选择代码'; });
      feedbackTimer = setTimeout(function () { status.textContent = ''; }, 2500);
    });
  });

  }

  // ---------- KaTeX ----------
  function renderMath() {
    var elements = document.querySelectorAll('.content .math-inline, .content .math-block');
    if (!elements.length) return Promise.resolve();
    var ready = window.katex ? Promise.resolve() : loadVendor(staticURL('vendor/katex.min.js'));
    return ready.then(function () {
      if (!window.katex) { console.warn('rust-viewer: katex.min.js loaded without defining window.katex'); return; }
      elements.forEach(function (element) {
        var display = element.classList.contains('math-block');
        var source = element.textContent;
        var delimiterLength = display ? 2 : 1;
        katex.render(source.slice(delimiterLength, -delimiterLength), element, {
          displayMode: display,
          throwOnError: false
        });
      });
    }).catch(function () {});
  }
  // ---------- Mermaid 放大查看 ----------
  function setupDiagrams() {
  document.querySelectorAll('.content .mermaid').forEach(function (diagram) {
    // mermaid.run 会替换节点内容，渲染前保留源码供查看与复制。
    var source = diagram.textContent;
    var actions = document.createElement('div');
    actions.className = 'diagram-actions';
    var viewSource = document.createElement('button');
    viewSource.type = 'button';
    viewSource.textContent = '查看源码';
    var copySource = document.createElement('button');
    copySource.type = 'button';
    copySource.textContent = '复制源码';
    var zoomButton = document.createElement('button');
    zoomButton.type = 'button';
    zoomButton.textContent = '放大查看图表';
    var sourcePanel = document.createElement('pre');
    sourcePanel.className = 'diagram-source';
    sourcePanel.hidden = true;
    sourcePanel.textContent = source;
    var copyStatus = document.createElement('span');
    copyStatus.setAttribute('role', 'status');
    copyStatus.className = 'copy-status';
    actions.appendChild(viewSource);
    actions.appendChild(copySource);
    actions.appendChild(zoomButton);
    actions.appendChild(sourcePanel);
    actions.appendChild(copyStatus);
    diagram.parentNode.insertBefore(actions, diagram);

    viewSource.addEventListener('click', function () {
      sourcePanel.hidden = !sourcePanel.hidden;
      viewSource.textContent = sourcePanel.hidden ? '查看源码' : '隐藏源码';
    });
    var feedbackTimer;
    copySource.addEventListener('click', function () {
      clearTimeout(feedbackTimer);
      var promise = navigator.clipboard && navigator.clipboard.writeText
        ? navigator.clipboard.writeText(source)
        : Promise.reject(new Error('Clipboard unavailable'));
      promise.then(function () { copyStatus.textContent = '已复制'; }, function () { copyStatus.textContent = '复制失败，请手动选择源码'; });
      feedbackTimer = setTimeout(function () { copyStatus.textContent = ''; }, 2500);
    });

    function openDiagram(event) {
      var svg = diagram.querySelector('svg');
      if (!svg) return;
      if (event && event.target && event.target.closest && event.target.closest('a')) return;
      var dialog = document.createElement('dialog');
      dialog.className = 'diagram-dialog';
      dialog.setAttribute('aria-label', '图表放大查看');
      var controls = document.createElement('div');
      controls.className = 'diagram-controls';
      var zoomOut = document.createElement('button');
      var zoomIn = document.createElement('button');
      var fit = document.createElement('button');
      var close = document.createElement('button');
      var level = document.createElement('span');
      zoomOut.type = zoomIn.type = fit.type = close.type = 'button';
      zoomOut.textContent = '缩小';
      zoomIn.textContent = '放大';
      fit.textContent = '适应窗口';
      close.textContent = '关闭';
      level.setAttribute('role', 'status');
      controls.appendChild(zoomOut);
      controls.appendChild(zoomIn);
      controls.appendChild(fit);
      controls.appendChild(level);
      controls.appendChild(close);
      close.addEventListener('click', function () { dialog.close(); });
      var viewport = document.createElement('div');
      viewport.className = 'diagram-viewport';
      viewport.tabIndex = 0;
      viewport.setAttribute('role', 'region');
      viewport.setAttribute('aria-label', '图表视图，可拖动与双指缩放');
      var clone = svg.cloneNode(true);
      clone.style.maxWidth = 'none';
      clone.style.maxHeight = 'none';
      viewport.appendChild(clone);
      dialog.appendChild(controls);
      dialog.appendChild(viewport);
      document.body.appendChild(dialog);
      dialog.addEventListener('close', function () {
        dialog.remove();
        zoomButton.focus();
        setTimeout(retryDeferredUpdates, 0);
      }, { once: true });
      dialog.addEventListener('keydown', function (event) {
        if (event.key === 'Escape') dialog.close();
      });
      dialog.showModal();

      var viewBox = svg.viewBox && svg.viewBox.baseVal;
      var bounds = svg.getBoundingClientRect();
      var intrinsicWidth = svg.width && svg.width.baseVal;
      var intrinsicHeight = svg.height && svg.height.baseVal;
      var hasViewBox = viewBox && viewBox.width > 0 && viewBox.height > 0;
      var hasIntrinsicSize = intrinsicWidth && intrinsicHeight && intrinsicWidth.unitType !== 2 && intrinsicHeight.unitType !== 2 && intrinsicWidth.value > 0 && intrinsicHeight.value > 0;
      var naturalWidth = hasViewBox ? viewBox.width : hasIntrinsicSize ? intrinsicWidth.value : bounds.width;
      var naturalHeight = hasViewBox ? viewBox.height : hasIntrinsicSize ? intrinsicHeight.value : bounds.height;
      var aspect = naturalWidth > 0 && naturalHeight > 0 ? naturalHeight / naturalWidth : 1;
      var baseWidth;
      var zoom;
      var maxZoom;
      function drawZoom() {
        clone.style.width = baseWidth * zoom / 100 + 'px';
        clone.style.height = baseWidth * zoom / 100 * aspect + 'px';
        level.textContent = zoom + '%';
        zoomOut.disabled = zoom === 25;
        zoomIn.disabled = zoom === maxZoom;
      }
      function fitDiagram() {
        dialog.style.width = '';
        var width = Math.min(naturalWidth || viewport.clientWidth, viewport.clientWidth);
        dialog.style.width = Math.max(360, width + 34) + 'px';
        // Measure the flex area left after the toolbar, including when it wraps.
        viewport.style.height = '100vh';
        clone.style.display = 'none';
        baseWidth = Math.max(1, Math.floor(Math.min(width, viewport.clientWidth, viewport.clientHeight / aspect)));
        clone.style.display = 'block';
        viewport.style.height = '';
        zoom = 100;
        maxZoom = Math.max(400, Math.ceil(naturalWidth / baseWidth * 100));
        drawZoom();
        viewport.scrollLeft = viewport.scrollTop = 0;
      }
      function setZoom(value, focalX, focalY) {
        var next = Math.max(25, Math.min(maxZoom, value));
        if (next === zoom) return;
        var rect = viewport.getBoundingClientRect();
        var fx = focalX == null ? viewport.clientWidth / 2 : focalX - rect.left;
        var fy = focalY == null ? viewport.clientHeight / 2 : focalY - rect.top;
        var scale = zoom / 100;
        var left = Math.max(0, (viewport.clientWidth - baseWidth * scale) / 2);
        var contentX = (viewport.scrollLeft + fx - left) / scale;
        var contentY = (viewport.scrollTop + fy) / scale;
        zoom = next;
        var nextScale = zoom / 100;
        drawZoom();
        var nextLeft = Math.max(0, (viewport.clientWidth - baseWidth * nextScale) / 2);
        viewport.scrollLeft = contentX * nextScale + nextLeft - fx;
        viewport.scrollTop = contentY * nextScale - fy;
      }
      zoomOut.addEventListener('click', function () { setZoom(zoom - 25); });
      zoomIn.addEventListener('click', function () { setZoom(zoom + 25); });
      fit.addEventListener('click', fitDiagram);
      fitDiagram();

      var pointers = new Map();
      var pinch = null;
      var lastDrag = null;
      viewport.addEventListener('pointerdown', function (event) {
        if (viewport.setPointerCapture) viewport.setPointerCapture(event.pointerId);
        pointers.set(event.pointerId, { x: event.clientX, y: event.clientY });
        if (pointers.size === 1) {
          lastDrag = { x: event.clientX, y: event.clientY };
        } else if (pointers.size === 2) {
          var pair = Array.from(pointers.values());
          pinch = {
            distance: Math.hypot(pair[0].x - pair[1].x, pair[0].y - pair[1].y),
            zoom: zoom
          };
          lastDrag = null;
        }
      });
      viewport.addEventListener('pointermove', function (event) {
        if (!pointers.has(event.pointerId)) return;
        pointers.set(event.pointerId, { x: event.clientX, y: event.clientY });
        if (pointers.size >= 2 && pinch) {
          var pair = Array.from(pointers.values());
          var distance = Math.hypot(pair[0].x - pair[1].x, pair[0].y - pair[1].y);
          var midX = (pair[0].x + pair[1].x) / 2;
          var midY = (pair[0].y + pair[1].y) / 2;
          if (pinch.distance > 0) setZoom(pinch.zoom * distance / pinch.distance, midX, midY);
        } else if (pointers.size === 1 && lastDrag) {
          viewport.scrollLeft -= event.clientX - lastDrag.x;
          viewport.scrollTop -= event.clientY - lastDrag.y;
          lastDrag = { x: event.clientX, y: event.clientY };
        }
      });
      function endPointer(event) {
        pointers.delete(event.pointerId);
        if (pointers.size === 1) {
          var remaining = Array.from(pointers.values())[0];
          lastDrag = { x: remaining.x, y: remaining.y };
        } else {
          lastDrag = null;
        }
        if (pointers.size < 2) pinch = null;
      }
      viewport.addEventListener('pointerup', endPointer);
      viewport.addEventListener('pointercancel', endPointer);
    }
    zoomButton.addEventListener('click', openDiagram);
    diagram.addEventListener('click', openDiagram);
  });

  }

  function renderDiagrams() {
    var diagrams = document.querySelectorAll('.content .mermaid');
    if (!diagrams.length) return Promise.resolve();
    var ready = window.mermaid ? Promise.resolve() : loadVendor(staticURL('vendor/mermaid.min.js'));
    return ready.then(function () {
      if (!window.mermaid) { console.warn('rust-viewer: mermaid.min.js loaded without defining window.mermaid'); return; }
      mermaid.initialize({ startOnLoad: false, theme: document.documentElement.dataset.theme === 'dark' ? 'dark' : 'default' });
      return Promise.resolve(mermaid.run({ nodes: diagrams }));
    }).catch(function () {});
  }

  // ---------- HTML 笔记（不透明源 iframe） ----------
  // 外壳与正文只交换导航请求、锚点、交互与就绪状态；正文脚本无法触达外壳 DOM。
  var activeIframe = null;
  var pendingFrameFinish = null;
  function currentIframe() {
    if (activeIframe && activeIframe.isConnected) return activeIframe;
    var frame = document.querySelector('.content .html-frame');
    var iframe = frame ? frame.querySelector('iframe.html-note') : null;
    activeIframe = iframe;
    return iframe;
  }
  function currentHtmlFrame() { return document.querySelector('.content .html-frame'); }
  function setFrameStatus(frame, message) {
    if (!frame) return;
    var status = frame.querySelector('.html-status');
    if (!status) return;
    status.textContent = message || '';
    status.hidden = !message;
  }
  function postToFrame(type, payload) {
    var iframe = currentIframe();
    if (!iframe || !iframe.contentWindow) return;
    try {
      iframe.contentWindow.postMessage(Object.assign({ rvNote: 2, type: type }, payload || {}), '*');
    } catch (_) {}
  }
  function scrollFrameToHash() {
    if (!location.hash) return;
    var anchor = '';
    try { anchor = decodeURIComponent(location.hash.slice(1)); } catch (_) { return; }
    if (anchor) postToFrame('scroll', { anchor: anchor });
  }
  function bindHtmlOutline() {
    if (!outline) return;
    outline.querySelectorAll('a[data-rv-anchor]').forEach(function (link) {
      if (link.dataset.rvBound === '1') return;
      link.dataset.rvBound = '1';
      link.addEventListener('click', function (event) {
        if (!currentHtmlFrame()) return;
        event.preventDefault();
        var anchor = link.dataset.rvAnchor || '';
        try { history.replaceState(null, '', '#' + encodeURIComponent(anchor)); } catch (_) {}
        postToFrame('scroll', { anchor: anchor });
      });
    });
  }
  // 正文端点先探测状态：iframe load 不代表正文可用（404 落地页也会触发 load）。
  function probeHtmlFrame(frame, iframe) {
    var src = iframe.getAttribute('src') || '';
    if (!src) return;
    fetch(src, { method: 'HEAD', cache: 'no-store' }).then(function (response) {
      if (!response.ok) {
        iframe.hidden = true;
        setFrameStatus(frame, '正文加载失败（HTTP ' + response.status + '），请稍后重试。');
      }
    }).catch(function () {
      iframe.hidden = true;
      setFrameStatus(frame, '正文加载失败，请检查服务是否可用。');
    });
  }
  // 正文可能在外壳脚本注册监听之前就绪：显式握手（ping -> ready），直到确认或放弃。
  var framePingTimer = null;
  function startFrameHandshake() {
    if (framePingTimer) clearInterval(framePingTimer);
    var attempts = 0;
    postToFrame('ping');
    framePingTimer = setInterval(function () {
      if (attempts++ > 20) { clearInterval(framePingTimer); framePingTimer = null; return; }
      postToFrame('ping');
    }, 500);
  }
  // 同一篇 HTML 内改 hash 不会重载外壳：显式转发锚点。
  if (typeof window !== 'undefined' && window.addEventListener) window.addEventListener('hashchange', function () { scrollFrameToHash(); });
  function stopFrameHandshake() {
    if (framePingTimer) { clearInterval(framePingTimer); framePingTimer = null; }
  }
  function setupHtmlIframe() {
    var frame = currentHtmlFrame();
    if (!frame) return;
    var iframe = frame.querySelector('iframe.html-note');
    if (!iframe) return;
    activeIframe = iframe;
    probeHtmlFrame(frame, iframe);
    bindHtmlOutline();
    scrollFrameToHash();
    startFrameHandshake();
  }
  // 作者脚本与适配脚本同处一个 sandbox 文档，event.source 无法区分二者：
  // 改地址、抢焦点、开标签这类请求一律要求父窗口处于瞬时用户激活窗口内，
  // 定时器/伪造 postMessage 不满足该条件；未提供 UserActivation API 的环境按未激活处理。
  function userActivated() {
    var activation = typeof navigator !== 'undefined' && navigator.userActivation;
    return !!(activation && activation.isActive);
  }
  function showResourceFailure(iframe, address) {
    if (typeof address !== 'string' || address.length > 4096) return;
    var url;
    try { url = new URL(address); } catch (_) { return; }
    if ((url.protocol !== 'http:' && url.protocol !== 'https:') || url.origin === location.origin) return;
    url.username = url.password = '';
    var panel = iframe.parentNode.querySelector('.html-resource-status');
    if (!panel) return;
    var list = panel.querySelector('ul');
    if (Array.from(list.children).some(function (item) { return item.textContent === url.href; })) return;
    var item = document.createElement('li');
    item.textContent = url.href;
    list.appendChild(item);
    panel.hidden = false;
  }
  if (typeof window !== 'undefined' && window.addEventListener) window.addEventListener('message', function (event) {
    var iframe = currentIframe();
    if (!iframe || event.source !== iframe.contentWindow) return;
    var data = event.data;
    if (!data || data.rvNote !== 1 || typeof data.type !== 'string') return;
    if (data.type === 'resource-failed') { showResourceFailure(iframe, data.url); return; }
    var frame = currentHtmlFrame();
    if (!frame) return;
    if (data.type === 'ready') {
      var firstReady = frame.dataset.rvReady !== '1';
      frame.dataset.rvReady = '1';
      stopFrameHandshake();
      setFrameStatus(frame, '');
      if (pendingFrameFinish) { var finish = pendingFrameFinish; pendingFrameFinish = null; finish(true); return; }
      if (firstReady) scrollFrameToHash();
      return;
    }
    if (data.type === 'hello') return;
    if (data.type === 'hash' && typeof data.hash === 'string') {
      if (!userActivated()) return;
      if (/^#[A-Za-z0-9_\-.:%]*$/.test(data.hash)) {
        try { history.replaceState(null, '', data.hash || '#'); } catch (_) {}
      }
      return;
    }
    if (data.type === 'search') { if (userActivated()) openSearch(); return; }
    if (data.type === 'external' && typeof data.url === 'string') {
      if (!userActivated()) return;
      var url;
      try { url = new URL(data.url); } catch (_) { return; }
      if (url.protocol === 'http:' || url.protocol === 'https:') {
        window.open(url.href, '_blank', 'noopener,noreferrer');
      }
      return;
    }
    if (data.type === 'navigate' && typeof data.path === 'string') {
      if (!userActivated()) return;
      var path = data.path;
      if (path.charAt(0) === '/' && path.indexOf('//') !== 0 && !/[\u0000-\u001f\u007f\\]/.test(path)) location.href = path;
      return;
    }
    if (data.type === 'unsupported') { if (userActivated()) showArticleNotice('该链接类型不受支持，已阻止打开。'); }
  });

  // 刷新时保留旧正文，直到新 iframe 明确就绪：fetch 失败或超时即回退并标注旧版本。
  function applyHtmlArticle(content, replacement, request) {
    var oldFrame = content.querySelector('.html-frame');
    var newFrame = replacement.querySelector('.html-frame');
    if (!oldFrame || !newFrame) return false;
    var oldSrc = oldFrame.getAttribute('data-rv-src') || '';
    var newSrc = newFrame.getAttribute('data-rv-src') || '';
    if (oldSrc === newSrc) {
      articleMarkup = replacement.innerHTML;
      if (articleNotice) showArticleNotice('');
      return true;
    }
    var oldIframe = oldFrame.querySelector('iframe.html-note');
    var nextIframe = newFrame.querySelector('iframe.html-note');
    if (!oldIframe || !nextIframe) return false;
    var settled = false;
    var timer;
    function finish(ok) {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (pendingFrameFinish === finish) pendingFrameFinish = null;
      if (request !== articleRequest) return;
      if (ok) {
        oldFrame.remove();
        newFrame.hidden = false;
        articleMarkup = content.innerHTML;
        if (articleNotice) showArticleNotice('');
      } else {
        newFrame.remove();
        activeIframe = oldIframe;
        showArticleNotice('旧版本，正在重试。');
      }
    }
    newFrame.hidden = true;
    content.appendChild(newFrame);
    activeIframe = nextIframe;
    pendingFrameFinish = finish;
    timer = setTimeout(function () { finish(false); }, 8000);
    probeHtmlFrame(newFrame, nextIframe);
    return true;
  }

  function initializeArticle() {
    setupMetadata();
    buildOutline();
    setupCopyButtons();
    renderMath();
    setupDiagrams();
    renderDiagrams();
  }
  var initialContent = document.querySelector('.content');
  var articleMarkup = initialContent ? initialContent.innerHTML : null;
  initializeArticle();
  setupHtmlIframe();

  // The status revision is global; discard older responses and keep the last
  // readable article when a file is missing or a request temporarily fails.
  var articleRequest = 0;
  var articleController = null;
  var articleNeedsRetry = false;
  var deferredArticle = null;
  var articleNotice;
  var svgSources = new WeakMap();
  var svgReloadSession = Date.now().toString(36) + Math.random().toString(36).slice(2);
  var svgReloadSequence = 0;
  function refreshLocalSvgImages(content, request) {
    content.querySelectorAll('img').forEach(function (image) {
      // Responsive image selection can choose a different resource independently of src.
      if (image.hasAttribute('srcset') || image.closest('picture')) return;
      var source = image.getAttribute('src');
      if (!source) return;
      var previous = svgSources.get(image);
      var original = previous && previous.rendered === source ? previous.original : source;
      var url;
      try { url = new URL(original, document.baseURI); } catch (_) { return; }
      if (url.origin !== location.origin || !/^https?:$/.test(url.protocol) || !/\.(?:svg|png|jpe?g|gif|webp)$/i.test(url.pathname) || url.searchParams.getAll('view').includes('note')) return;
      // A distinct URL forces a new image resource in Chrome; retain the original
      // query and fragment, and probe before replacing the currently visible image.
      var hash = url.hash;
      url.hash = '';
      var busted = url.href + (url.search ? '&' : '?') + 'rv_reload=' + svgReloadSession + '-' + (++svgReloadSequence) + hash;
      var probe = new Image();
      probe.onload = function () {
        if (request === articleRequest && image.isConnected && image.getAttribute('src') === source) {
          svgSources.set(image, { original: original, rendered: busted });
          image.setAttribute('src', busted);
        }
      };
      probe.src = busted;
    });
  }
  function showArticleNotice(message) {
    if (!articleNotice) {
      articleNotice = document.createElement('div');
      articleNotice.setAttribute('role', 'status');
      articleNotice.style.cssText = 'position:fixed;bottom:1rem;right:1rem;z-index:20;padding:.5rem 1rem;background:var(--bg);color:var(--fg);border:1px solid var(--border)';
      document.body.appendChild(articleNotice);
    }
    articleNotice.textContent = message;
    articleNotice.hidden = !message;
  }
  function refreshArticle(instance, revision) {
    var content = document.querySelector('.content');
    if (!content || !rightBtn) return; // The home page is not an article.
    var request = ++articleRequest;
    if (articleController) articleController.abort();
    articleController = new AbortController();
    deferredArticle = null;
    articleNeedsRetry = false;
    boundedRequest(location.pathname + location.search, { cache: 'no-store' }, function (response) {
      if (!response.ok) throw new Error(response.status === 404 ? '文章已删除或不可访问；显示上次内容，正在重试。' : '文章刷新失败；显示上次内容，正在重试。');
      return response.text();
    }, articleController).then(function (html) {
      if (request !== articleRequest || instance !== seenInstance || revision !== seenRevision) return;
      var parsed = new DOMParser().parseFromString(html, 'text/html');
      var replacement = parsed.querySelector('main.content');
      if (!replacement || !parsed.querySelector('#rightBtn')) throw new Error('invalid article response');
      if (replacement.innerHTML === articleMarkup) {
        refreshLocalSvgImages(content, request);
        if (articleNotice) showArticleNotice('');
        return;
      }
      deferredArticle = { content: content, replacement: replacement, request: request, instance: instance, revision: revision };
      applyArticle();
    }).catch(function (error) {
      if (request === articleRequest) {
        articleNeedsRetry = true;
        showArticleNotice(error.message && error.message.indexOf('文章') === 0 ? error.message : '文章刷新失败；显示上次内容，正在重试。');
      }
    });
  }
  function applyArticle() {
      if (!deferredArticle) return;
      var pending = deferredArticle;
      if (pending.request !== articleRequest || pending.instance !== seenInstance || pending.revision !== seenRevision) {
        deferredArticle = null;
        return;
      }
      var content = pending.content, replacement = pending.replacement, request = pending.request;
      if (interactionIn(content) || (outline && interactionIn(outline)) || document.querySelector('dialog.diagram-dialog[open]') || document.querySelector('dialog.modal[open]')) return;
      if (typeof content.querySelector === 'function' && content.querySelector('.html-frame') && typeof replacement.querySelector === 'function' && replacement.querySelector('.html-frame')) {
        if (applyHtmlArticle(content, replacement, request)) { deferredArticle = null; return; }
      }
      deferredArticle = null;
      articleMarkup = replacement.innerHTML;
      var scrollTop = content.scrollTop;
      var scrollLeft = content.scrollLeft;
      function detailStates(root) {
        var states = new Map();
        root.querySelectorAll('details').forEach(function (element) {
          var summary = Array.from(element.children).find(function (child) { return child.tagName === 'SUMMARY'; });
          var key = summary && summary.textContent.trim();
          if (key) states.set(key, states.has(key) ? null : { open: element.open });
        });
        return states;
      }
      var detailsState = detailStates(content);
      var newDetails = detailStates(replacement);
      content.replaceChildren.apply(content, Array.from(replacement.childNodes));
      content.querySelectorAll('details').forEach(function (element) {
        var summary = Array.from(element.children).find(function (child) { return child.tagName === 'SUMMARY'; });
        var key = summary && summary.textContent.trim();
        if (key && detailsState.get(key) && newDetails.get(key)) element.open = detailsState.get(key).open;
      });
      initializeArticle();
      refreshLocalSvgImages(content, request);
      content.scrollTop = scrollTop;
      content.scrollLeft = scrollLeft;
      if (articleNotice) showArticleNotice('');
  }
  function retryDeferredUpdates() {
    applyArticle();
    applySidebar();
  }
  document.addEventListener('selectionchange', retryDeferredUpdates);
  document.addEventListener('focusout', function () { setTimeout(retryDeferredUpdates, 0); });
  // Also retry if an interaction ends without either event reaching the document.
  setInterval(retryDeferredUpdates, 1000);

  // ---------- 搜索 ----------
  var modal = document.getElementById('searchModal');
  var input = document.getElementById('searchInput');
  var results = document.getElementById('searchResults');
  var status = document.getElementById('searchStatus');
  var searchOpener = null;
  function searchFocusables() {
    return Array.from(modal.querySelectorAll('button, input, a[href], select, textarea, [tabindex]')).filter(function (element) {
      return !element.disabled && element.tabIndex !== -1;
    });
  }
  var hits = [];
  var searchTotal = 0;
  var searchTerms = [];
  var sel = 0;
  var timer = null;
  var searchRequest = 0;
  var searchController = null;
  var searchRefresh = false;
  var composing = false;
  function cancelSearch() {
    searchRequest++;
    clearTimeout(timer);
    if (searchController) searchController.abort();
    searchController = null;
  }

  function openSearch() {
    if (modal.open) { input.focus(); return; }
    searchOpener = document.activeElement;
    cancelSearch();
    clearTimeout(timer);
    hits = []; searchTotal = 0; searchTerms = [];
    modal.showModal();
    input.value = '';
    results.innerHTML = '<div class="empty">输入关键词开始搜索</div>';
    status.textContent = '输入关键词开始搜索';
    input.focus();
  }
  function closeSearch() { if (modal.open) modal.close(); }
  modal?.addEventListener('close', function () {
    cancelSearch();
    var target = searchOpener && searchOpener.isConnected ? searchOpener : document.getElementById('searchBtn');
    if (target) target.focus();
  });

  document.getElementById('searchBtn')?.addEventListener('click', openSearch);
  document.getElementById('searchClose')?.addEventListener('click', closeSearch);
  modal?.addEventListener('click', function (e) { if (e.target === modal) closeSearch(); });

  document.addEventListener('keydown', function (e) {
    if (e.isComposing || e.keyCode === 229) return;
    if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'k') {
      e.preventDefault(); openSearch(); return;
    }
    if (e.key === 'Escape' && !modal.open && document.body.classList.contains('focus')) {
      // 图表放大框等已打开的 dialog 自己处理 Esc；不能让同一次按键顺带退出纯阅读。
      if (e.target && e.target.closest && e.target.closest('dialog')) return;
      e.preventDefault(); setFocus(false); return;
    }
    if (!modal.open) return;
    if (e.key === 'Escape') { e.preventDefault(); closeSearch(); return; }
    if (e.key === 'Tab') {
      var focusable = searchFocusables();
      var index = focusable.indexOf(document.activeElement);
      // If the browser focused an implicit target (e.g. the scrollable result
      // list), let Tab continue instead of yanking focus back to the header.
      if (index === -1) return;
      if (e.shiftKey && index === 0) { e.preventDefault(); focusable[focusable.length - 1].focus(); }
      else if (!e.shiftKey && index === focusable.length - 1) { e.preventDefault(); focusable[0].focus(); }
      return;
    }
    if (e.key === 'ArrowDown') { e.preventDefault(); move(1); }
    if (e.key === 'ArrowUp') { e.preventDefault(); move(-1); }
    if (e.key === 'Enter' && document.activeElement === input && hits[sel]) {
      e.preventDefault(); results.querySelectorAll('a.hit')[sel].click();
    }
  });

  function move(d) {
    if (!hits.length) return;
    sel = document.activeElement === input ? (d > 0 ? 0 : hits.length - 1) : (sel + d + hits.length) % hits.length;
    updateSelection();
    results.querySelectorAll('a.hit')[sel].focus();
  }

  function runSearch() {
    cancelSearch();
    var request = searchRequest;
    var q = input.value.trim();
    // An index refresh keeps the open list usable: remember the focused hit and
    // restore it once the same query has produced new results.
    var active = document.activeElement;
    var keep = searchRefresh && active && active.dataset && active.dataset.i !== undefined ? Number(active.dataset.i) : null;
    searchRefresh = false;
    hits = []; searchTotal = 0; searchTerms = []; sel = 0;
    results.innerHTML = q ? '<div class="empty">搜索中…</div>' : '<div class="empty">输入关键词开始搜索</div>';
    status.textContent = q ? '搜索中…' : '输入关键词开始搜索';
    if (!q) return;
    timer = setTimeout(function () {
      searchController = new AbortController();
      boundedRequest('/api/search?q=' + encodeURIComponent(q) + '&show_verify=' + showVerify, { cache: 'no-store' }, function (r) {
        if (!r.ok) throw new Error(r.status === 400 ? '搜索内容过长，请缩短后重试。' : '搜索失败，请重试。');
        return r.json();
      }, searchController).then(function (data) {
        if (request !== searchRequest) return;
        if (!data || typeof data.total !== 'number' || !Array.isArray(data.hits) || !Array.isArray(data.terms)) throw new Error('搜索失败，请重试。');
        searchTotal = data.total;
        searchTerms = data.terms.filter(function (term) { return typeof term === 'string' && term; });
        hits = data.hits.filter(function (hit) {
          if (!hit || typeof hit.url !== 'string' || !hit.url.startsWith('/') || hit.url.startsWith('//') || /[\\\u0000-\u001f\u007f]/.test(hit.url)) return false;
          try { return new URL(hit.url, location.origin).origin === location.origin; } catch (_) { return false; }
        });
        sel = keep === null || !hits.length ? 0 : Math.max(0, Math.min(keep, hits.length - 1));
        renderHits();
        if (keep !== null && hits.length) {
          var focused = results.querySelectorAll('a.hit')[sel];
          if (focused) focused.focus();
        }
      }).catch(function (error) {
        if (request !== searchRequest) return;
        hits = []; sel = 0;
        results.textContent = error.message === '搜索内容过长，请缩短后重试。' ? error.message : '搜索失败，请重试。';
        status.textContent = results.textContent;
      });
    }, 120);
  }
  // IME 组字期间不发请求、不清空/刷新已有结果；compositionend 后按最终文本搜一次。
  input?.addEventListener('compositionstart', function () {
    composing = true;
    // 停掉组字前遗留的防抖与在途请求，避免组字期间发请求或迟到的响应刷新结果；
    // 当前展示的结果列表保持原样。
    cancelSearch();
  });
  input?.addEventListener('compositionend', function () {
    composing = false;
    runSearch();
  });
  input?.addEventListener('input', function (e) {
    if (composing || (e && e.isComposing)) return;
    runSearch();
  });

  function renderHits() {
    status.textContent = hits.length
      ? (searchTotal > hits.length ? '找到 ' + searchTotal + ' 个结果，当前显示 ' + hits.length + ' 条' : '找到 ' + hits.length + ' 个结果')
      : '无结果';
    if (!hits.length) { results.innerHTML = '<div class="empty">无结果</div>'; return; }
    var html = '';
    hits.forEach(function (h, i) {
      html += '<a class="hit' + (i === sel ? ' sel' : '') + '" href="' + esc(h.url) + '" data-i="' + i + '">' +
        '<div class="ht">' + esc(h.title) + '</div>' +
        '<div class="hc">' + esc(h.category) + '</div>' +
        '<div class="hs">' + hl(String(h.snippet || ''), searchTerms) + '</div></a>';
    });
    results.innerHTML = html;
    results.querySelectorAll('.hit').forEach(function (el) {
      el.addEventListener('focus', function () { sel = +el.dataset.i; updateSelection(); });
    });
  }

  function updateSelection() {
    results.querySelectorAll('.hit').forEach(function (el, i) { el.classList.toggle('sel', i === sel); });
  }

  // 高亮词表来自服务端响应 terms（与摘要同源），不再按空格切查询串。
  function hl(text, terms) {
    var patterns = terms.filter(function (term) { return typeof term === 'string' && term; }).sort(function (a, b) { return b.length - a.length; }).map(function (term) {
      return term.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    });
    if (!patterns.length) return esc(text);
    var re = new RegExp(patterns.join('|'), 'gi');
    var out = '', last = 0, match;
    while ((match = re.exec(text)) !== null) {
      out += esc(text.slice(last, match.index)) + '<mark>' + esc(match[0]) + '</mark>';
      last = match.index + match[0].length;
    }
    return out + esc(text.slice(last));
  }
})();
