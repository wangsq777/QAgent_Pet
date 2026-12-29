(() => {
    'use strict';

    const form = document.getElementById('account-profile-form');
    const fields = document.getElementById('account-profile-fields');
    const nickname = document.getElementById('account-nickname');
    const preview = document.getElementById('account-avatar-preview');
    const choose = document.getElementById('account-avatar-choose');
    const reset = document.getElementById('account-avatar-reset');
    const fileInput = document.getElementById('account-avatar-file');
    const status = document.getElementById('account-profile-status');
    let savedProfile;
    let draftAvatar;

    function setStatus(message, error = false) {
        status.textContent = message;
        status.classList.toggle('is-error', error);
    }

    function paintPreview() {
        renderAccountAvatar(preview, nickname.value.trim(), draftAvatar);
        reset.hidden = !draftAvatar;
    }

    function showSavedProfile(profile) {
        savedProfile = profile;
        nickname.value = profile.nickname;
        draftAvatar = profile.avatar_url;
        paintPreview();
        window.dispatchEvent(new CustomEvent('qa-account-profile-change', { detail: profile }));
    }

    async function readAvatar(file) {
        if (!['image/jpeg', 'image/png', 'image/webp'].includes(file.type)) {
            throw new Error('请选择 JPG、PNG 或 WebP 图片。');
        }
        if (file.size > 5 * 1024 * 1024) throw new Error('头像文件须小于或等于 5 MB。');

        const image = await createImageBitmap(file).catch(() => {
            throw new Error('无法打开这张图片，请换一张重试。');
        });
        try {
            const scale = Math.min(1, 256 / Math.max(image.width, image.height));
            const canvas = document.createElement('canvas');
            canvas.width = Math.max(1, Math.round(image.width * scale));
            canvas.height = Math.max(1, Math.round(image.height * scale));
            canvas.getContext('2d').drawImage(image, 0, 0, canvas.width, canvas.height);
            return canvas.toDataURL('image/png');
        } finally {
            image.close();
        }
    }

    choose.addEventListener('click', () => fileInput.click());
    fileInput.addEventListener('change', async () => {
        const file = fileInput.files[0];
        fileInput.value = '';
        if (!file) return;
        fields.disabled = true;
        setStatus('正在读取头像…');
        try {
            draftAvatar = await readAvatar(file);
            paintPreview();
            setStatus('头像已选好，保存后生效。');
        } catch (error) {
            setStatus(error.message, true);
        } finally {
            fields.disabled = false;
        }
    });

    reset.addEventListener('click', () => {
        draftAvatar = null;
        paintPreview();
        choose.focus();
        setStatus('保存后将使用默认头像。');
    });
    nickname.addEventListener('input', () => {
        if (!draftAvatar) paintPreview();
    });

    form.addEventListener('submit', async event => {
        event.preventDefault();
        if (fields.disabled) return;
        const name = nickname.value.trim();
        if (!name || Array.from(name).length > 20) {
            setStatus('请输入 1 到 20 个字符的用户名。', true);
            nickname.focus();
            return;
        }

        const changes = {};
        if (name !== savedProfile.nickname) changes.nickname = name;
        if (draftAvatar !== savedProfile.avatar_url) changes.avatar_url = draftAvatar;
        if (!Object.keys(changes).length) {
            nickname.value = savedProfile.nickname;
            setStatus('个人资料已是最新。');
            return;
        }

        fields.disabled = true;
        setStatus('正在保存个人资料…');
        try {
            showSavedProfile(await API.updateAccountProfile(changes));
            setStatus('个人资料已保存。');
        } catch (error) {
            setStatus(error instanceof TypeError ? '无法连接本地服务，请重试。' : error.message, true);
        } finally {
            fields.disabled = false;
        }
    });

    API.getAccountProfile().then(profile => {
        showSavedProfile(profile);
        fields.disabled = false;
    }).catch(() => setStatus('暂时无法读取个人资料，请刷新后重试。', true));
})();
