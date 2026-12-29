const shellIcons = {
    today: '<circle cx="12" cy="12" r="4"/><path d="M12 2v2m0 16v2M2 12h2m16 0h2M5 5l1.5 1.5M17.5 17.5 19 19M5 19l1.5-1.5M17.5 6.5 19 5"/>',
    discover: '<circle cx="12" cy="12" r="9"/><path d="m15.5 8.5-2 5-5 2 2-5 5-2Z"/>',
    want: '<path d="M5 3v9a7 7 0 0 0 14 0V3M3 3h18M8 21h8m-4-2v2"/><path d="M8 10h8"/>',
    life: '<path d="M12 21V11m0 4C4 15 3 10 3 6c7 0 9 3 9 9Zm0-4c0-6 3-8 9-8 0 6-3 8-9 8Z"/>',
    chat: '<path d="M21 15a4 4 0 0 1-4 4H8l-5 3V7a4 4 0 0 1 4-4h10a4 4 0 0 1 4 4Z"/><path d="M8 10h8m-8 4h5"/>',
    index: '<path d="m3 9 9-7 9 7v11a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2Z"/><path d="M9 22v-8h6v8"/>',
    desktop_pet: '<rect width="20" height="14" x="2" y="3" rx="2"/><path d="M8 21h8m-4-4v4"/>',
    settings: '<path d="M4 21v-7m0-4V3m8 18v-9m0-4V3m8 18v-5m0-4V3M1 14h6m2-6h6m2 8h6"/>',
    more: '<circle cx="5" cy="12" r="1"/><circle cx="12" cy="12" r="1"/><circle cx="19" cy="12" r="1"/>',
    moon: '<path d="M20 15.2A8.7 8.7 0 0 1 8.8 4a8.8 8.8 0 1 0 11.2 11.2Z"/>',
    screen: '<rect width="16" height="12" x="4" y="4" rx="2"/><path d="M8 20h8m-4-4v4m-5-9h10"/>',
    price: '<path d="M3 7v10a4 4 0 0 0 4 4h10a4 4 0 0 0 4-4v-6H7a4 4 0 1 1 0-8h10v8m0 5h.01"/>',
    planner: '<rect width="18" height="17" x="3" y="5" rx="2"/><path d="M7 3v4m10-4v4M3 10h18m-14 5h3m4 0h3"/>',
    book: '<path d="M12 6a6 6 0 0 0-6-3H3v16h3a6 6 0 0 1 6 3 6 6 0 0 1 6-3h3V3h-3a6 6 0 0 0-6 3v16"/>',
    story: '<path d="m12 3 1.8 5.2a3 3 0 0 0 2 2L21 12l-5.2 1.8a3 3 0 0 0-2 2L12 21l-1.8-5.2a3 3 0 0 0-2-2L3 12l5.2-1.8a3 3 0 0 0 2-2L12 3Z"/>',
    briefing: '<path d="M7 4h12M7 12h9M7 20h12M3 4h.01M3 12h.01M3 20h.01"/>',
    arrow: '<path d="M5 12h13m-5-5 5 5-5 5"/>',
    refresh: '<path d="M19 10a7 7 0 1 0 0 5m0-5V5m0 5h-5"/>'
};

const shellIcon = key => `<svg viewBox="0 0 24 24" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="1.65" stroke-linecap="round" stroke-linejoin="round">${shellIcons[key]}</svg>`;

const defaultAccountName = '主人';

function renderAccountAvatar(container, nickname, src) {
    const initial = Array.from(nickname || defaultAccountName)[0];
    container.textContent = initial;
    if (!src?.startsWith('data:image/png;base64,')) return;
    const image = document.createElement('img');
    image.alt = '';
    image.addEventListener('error', () => {
        if (container.contains(image)) container.textContent = initial;
    }, { once: true });
    image.src = src;
    container.replaceChildren(image);
}

function initAppShell(activeKey) {
    if (document.querySelector('.app-rail')) return;

    const primaryItems = [
        { key: 'today', label: '今天', href: 'today.html' },
        { key: 'discover', label: '发现与委托', compactLabel: '发现', href: 'discover.html' },
        { key: 'want', label: '休闲与阅读', compactLabel: '休闲', href: 'want.html?tab=leisure' },
        { key: 'life', label: '私人空间', href: 'life.html' }
    ];
    const secondaryItems = [
        { key: 'chat', label: '聊天', href: 'chat.html?ui=4' },
        { key: 'index', label: '宠物广场', href: 'index.html?ui=4' },
        { key: 'desktop_pet', label: '桌宠预览', href: 'desktop_pet.html?ui=4' },
        { key: 'settings', label: '设置', href: 'settings.html?ui=4' }
    ];
    const items = [...primaryItems, ...secondaryItems];
    const activeItem = items.find(item => item.key === activeKey) || primaryItems[0];
    const itemLink = item => `
        <a class="app-rail-link" href="${item.href}" title="${item.label}" data-key="${item.key}"${item === activeItem ? ' aria-current="page"' : ''}>
            <span class="app-rail-icon">${shellIcon(item.key)}</span>
            <span class="app-rail-label">${item.label}</span>
            ${item.compactLabel ? `<span class="app-rail-compact" aria-hidden="true">${item.compactLabel}</span>` : ''}
        </a>
    `;
    const profileLink = placement => `
        <a class="app-profile-link ${placement}" href="settings.html?ui=4#personal-profile">
            <span class="app-profile-avatar" aria-hidden="true"></span>
            <strong></strong>
        </a>
    `;

    const rail = document.createElement('nav');
    rail.className = 'app-rail';
    rail.setAttribute('aria-label', '主导航');
    rail.innerHTML = `
        ${profileLink('app-rail-brand')}
        <div class="app-rail-links">${primaryItems.map(itemLink).join('')}</div>
        <button class="app-rail-link app-rail-more${secondaryItems.includes(activeItem) ? ' active' : ''}"
                type="button" aria-controls="app-rail-secondary" aria-expanded="false">
            <span class="app-rail-icon">${shellIcon('more')}</span>
            <span>更多</span>
        </button>
        <div class="app-rail-links app-rail-secondary" id="app-rail-secondary">${secondaryItems.map(itemLink).join('')}</div>
    `;

    const topbar = document.createElement('header');
    topbar.className = 'app-topbar';
    topbar.innerHTML = `
        ${profileLink('app-topbar-profile')}
        <div class="app-topbar-path"><span>控制中心</span><span aria-hidden="true">/</span><strong>${activeItem.label}</strong></div>
        <div class="app-topbar-actions">
            <button type="button" id="shell-dnd-toggle" class="app-topbar-pill" aria-pressed="false">${shellIcon('moon')}<span>勿扰：关</span></button>
            <span class="app-dnd-status" role="status"></span>
        </div>
    `;

    const main = document.querySelector('main');
    if (main) {
        main.id ||= 'app-main';
        main.tabIndex = -1;
        const skip = document.createElement('a');
        skip.className = 'app-skip';
        skip.href = '#' + main.id;
        skip.textContent = '跳到主要内容';
        document.body.prepend(skip, rail, topbar);
    } else {
        document.body.prepend(rail, topbar);
    }
    document.body.classList.add('app-shell-enabled');
    for (const item of document.querySelectorAll('[data-app-icon]')) {
        if (shellIcons[item.dataset.appIcon]) item.innerHTML = shellIcon(item.dataset.appIcon);
    }

    const profileLinks = [rail.querySelector('.app-profile-link'), topbar.querySelector('.app-profile-link')];
    function paintProfile(profile) {
        const name = profile?.nickname || defaultAccountName;
        for (const link of profileLinks) {
            link.querySelector('strong').textContent = name;
            link.title = `${name} · 编辑个人资料`;
            link.setAttribute('aria-label', `${name}，编辑个人资料`);
            renderAccountAvatar(link.querySelector('.app-profile-avatar'), name, profile?.avatar_url);
        }
    }
    paintProfile();
    window.addEventListener('qa-account-profile-change', event => paintProfile(event.detail));
    if (activeKey !== 'settings') window.API?.getAccountProfile().then(paintProfile).catch(() => {});

    const more = rail.querySelector('.app-rail-more');
    const smallWindow = window.matchMedia('(max-width: 760px)');
    const showMore = open => more.setAttribute('aria-expanded', String(open));
    more.addEventListener('click', () => showMore(more.getAttribute('aria-expanded') !== 'true'));
    smallWindow.addEventListener('change', () => showMore(false));
    document.addEventListener('click', event => {
        if (!rail.contains(event.target)) showMore(false);
    });
    document.addEventListener('keydown', event => {
        if (event.key === 'Escape' && more.getAttribute('aria-expanded') === 'true') {
            showMore(false);
            more.focus();
        }
    });

    const dndBtn = topbar.querySelector('#shell-dnd-toggle');
    const status = topbar.querySelector('.app-dnd-status');
    const localDnd = () => localStorage.getItem('qagent_dnd_mode') === 'true';
    let dndVersion = 0;
    const paintDnd = enabled => {
        localStorage.setItem('qagent_dnd_mode', String(enabled));
        dndBtn.querySelector('span').textContent = enabled ? '勿扰：开' : '勿扰：关';
        dndBtn.setAttribute('aria-pressed', String(enabled));
        window.dispatchEvent(new CustomEvent('qa-dnd-change', { detail: { enabled } }));
    };
    async function syncDnd() {
        if (dndBtn.disabled) return;
        const version = ++dndVersion;
        status.textContent = '';
        paintDnd(localDnd());
        try {
            if (window.desktopAPI?.getConfig) {
                const config = await window.desktopAPI.getConfig();
                if (version === dndVersion) paintDnd(Boolean(config.dnd));
            }
        } catch {
            if (version === dndVersion) status.textContent = '暂时无法读取勿扰状态';
        }
    }
    dndBtn.addEventListener('click', async () => {
        dndVersion++;
        const enabled = !localDnd();
        dndBtn.disabled = true;
        status.textContent = '';
        try {
            const config = await window.desktopAPI?.setConfig?.({ dnd: enabled });
            paintDnd(Boolean(config?.dnd ?? enabled));
        } catch {
            status.textContent = '勿扰设置保存失败';
        } finally {
            dndBtn.disabled = false;
        }
    });
    window.desktopAPI?.onConfigUpdated?.(config => {
        if (!dndBtn.disabled && localDnd() !== Boolean(config.dnd)) {
            dndVersion++;
            status.textContent = '';
            paintDnd(Boolean(config.dnd));
        }
    });
    window.addEventListener('focus', syncDnd);
    syncDnd();
}

window.initAppShell = initAppShell;
