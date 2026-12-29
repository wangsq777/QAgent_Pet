(() => {
    'use strict';

    initAppShell('discover');

    const desktop = window.desktopAPI;
    const { node, note, render } = QACompanion;
    const jobs = document.getElementById('discover-jobs');
    const proposal = document.getElementById('discover-proposal');
    const draft = document.getElementById('discover-draft');
    const actions = [...document.querySelectorAll('[data-intent]')];
    const pets = ['hot_dog', 'cold_cat', 'mouse'];
    let sessionId = localStorage.getItem('qagent_session_id');
    let selected = null;
    let revision = 0;

    function updateAvatar(pet) {
        const image = document.getElementById('discover-pet');
        const avatar = localStorage.getItem('qagent_custom_avatar') || '';
        image.src = pet === 'custom'
            ? /^data:image\//i.test(avatar) ? avatar : 'images/custom_pet.svg'
            : 'images/' + (pets.includes(pet) ? pet : 'hot_dog') + '.png';
    }

    function refreshJobs() {
        const card = node('div', 'qa-card');
        jobs.replaceChildren(card);
        QAErrands.render(card, { type: 'inbox' });
    }

    function closeDraft(restoreFocus = true) {
        revision++;
        if (selected) {
            selected.setAttribute('aria-expanded', 'false');
            if (restoreFocus) selected.focus();
            selected = null;
        }
        draft.replaceChildren();
        proposal.hidden = true;
    }

    async function prepareAction(button) {
        if (selected === button) {
            closeDraft();
            return;
        }

        closeDraft(false);
        const current = revision;
        selected = button;
        button.setAttribute('aria-expanded', 'true');
        proposal.hidden = false;
        note(draft, '正在准备委托…');
        try {
            if (!desktop?.errand) throw new Error('请在 QAgent 桌面端新建委托。');
            const config = await desktop.getConfig();
            const session = config.session_id || (await desktop.ensureSession()).session_id;
            if (!session) throw new Error('桌宠尚未就绪，请稍后重试。');
            const result = await API.chat(session, button.dataset.intent);
            if (current !== revision) return;
            draft.replaceChildren();
            if (result.action) {
                render(draft, result.action);
                if (document.activeElement === button) draft.querySelector('input, select, .qa-button')?.focus();
            } else {
                note(draft, result.reply);
            }
        } catch (error) {
            if (current === revision) note(draft, error.message || '暂时无法准备委托，请重试。', true);
        }
    }

    actions.forEach(button => button.addEventListener('click', () => prepareAction(button)));
    document.getElementById('discover-close').addEventListener('click', () => closeDraft());
    document.getElementById('discover-refresh').addEventListener('click', refreshJobs);
    proposal.addEventListener('keydown', event => {
        if (event.key === 'Escape' && !event.isComposing) closeDraft();
    });
    draft.addEventListener('qa-errand-change', refreshJobs);
    desktop?.onProactiveEvent?.(() => {
        if (!jobs.contains(document.activeElement)) refreshJobs();
    });
    desktop?.onConfigUpdated?.(config => {
        updateAvatar(config.pet_type);
        if (sessionId !== config.session_id) {
            sessionId = config.session_id;
            closeDraft(proposal.contains(document.activeElement));
            refreshJobs();
        }
    });

    updateAvatar(localStorage.getItem('qagent_pet_type'));
    refreshJobs();
})();
