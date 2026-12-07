(() => {
  const $ = (id) => document.getElementById(id);

  const MAX_NOTE_BYTES = 150_000; // must match server.js
  const MAX_IMAGE_BYTES = 8 * 1024 * 1024; // must match server.js
  const IMAGE_MAX_DIMENSION = 2000;
  const IMAGE_JPEG_QUALITY = 0.85;
  const IMAGE_SKIP_DOWNSCALE_BELOW_BYTES = 1.5 * 1024 * 1024; // not worth the CPU/quality cost below this

  // Large photos (phone cameras routinely produce 5-8MB files) dominate
  // upload time, especially on a slow uplink. Downscale/recompress before
  // encrypting so a typical photo shrinks to a few hundred KB. Any other image
  // keeps its pixels and only loses its metadata (public/strip-metadata.js),
  // which on a phone photo includes where it was taken. GIFs are never
  // redrawn, since that would collapse them to their first frame.
  async function prepareImage(file) {
    if (file.type !== 'image/gif' && file.size >= IMAGE_SKIP_DOWNSCALE_BELOW_BYTES) {
      const smaller = await redrawAsJpeg(file, { onlyToShrink: true });
      if (smaller && smaller.size < file.size) return smaller;
    }
    const stripped = stripImageMetadata(await file.arrayBuffer());
    if (stripped) return new Blob([stripped], { type: file.type });
    // Formats it can't clean up in place (AVIF, HEIC, ...) are redrawn instead.
    const redrawn = await redrawAsJpeg(file, { onlyToShrink: false });
    if (redrawn) return redrawn;
    throw new Error(
      "This browser can't open that image, so it can't remove its metadata (like where a photo was taken). Try a JPEG or PNG."
    );
  }

  // A canvas keeps nothing but the pixels. Null if the browser can't decode
  // the image, or when onlyToShrink and it's within both IMAGE_MAX_DIMENSION
  // and the upload cap already.
  async function redrawAsJpeg(file, { onlyToShrink }) {
    let bitmap;
    try {
      bitmap = await createImageBitmap(file);
      const scale = Math.min(1, IMAGE_MAX_DIMENSION / Math.max(bitmap.width, bitmap.height));
      if (onlyToShrink && scale >= 1 && file.size <= MAX_IMAGE_BYTES) return null;

      const canvas = document.createElement('canvas');
      canvas.width = Math.round(bitmap.width * scale);
      canvas.height = Math.round(bitmap.height * scale);
      const ctx = canvas.getContext('2d');
      // Flatten transparency to white before JPEG encoding (which has no alpha channel).
      ctx.fillStyle = '#fff';
      ctx.fillRect(0, 0, canvas.width, canvas.height);
      ctx.drawImage(bitmap, 0, 0, canvas.width, canvas.height);

      return await new Promise((resolve) => canvas.toBlob(resolve, 'image/jpeg', IMAGE_JPEG_QUALITY));
    } catch {
      return null;
    } finally {
      bitmap?.close?.();
    }
  }

  // fetch() has no upload progress event, so use XHR for the one request
  // large enough (an encrypted image) for progress feedback to matter.
  function uploadWithProgress(url, body, onProgress) {
    return new Promise((resolve, reject) => {
      const xhr = new XMLHttpRequest();
      xhr.open('POST', url);
      xhr.setRequestHeader('Content-Type', 'application/octet-stream');
      xhr.upload.addEventListener('progress', (e) => {
        if (e.lengthComputable) onProgress(e.loaded / e.total);
      });
      xhr.onload = () => {
        let parsed = {};
        try {
          parsed = JSON.parse(xhr.responseText);
        } catch {
          // ignore - handled by the status check below
        }
        if (xhr.status >= 200 && xhr.status < 300) {
          resolve(parsed);
        } else {
          reject(new Error(parsed.error || 'Failed to upload image.'));
        }
      };
      xhr.onerror = () => reject(new Error('Failed to upload image.'));
      xhr.send(body);
    });
  }

  // Offline, fetch() rejects with browser-specific wording ("Failed to
  // fetch", "Load failed").
  async function request(url, init) {
    try {
      return await fetch(url, init);
    } catch {
      throw new Error('Could not reach the server. Check your connection and try again.');
    }
  }

  const composeSection = $('compose');
  const resultSection = $('result');
  const revealSection = $('reveal');

  const noteMatch = location.pathname.match(/^\/n\/([A-Za-z0-9_-]+)$/);

  if (noteMatch) {
    initReveal(noteMatch[1]);
  } else {
    initCompose();
  }

  function initCompose() {
    composeSection.hidden = false;

    const input = $('note-input');
    input.hidden = false;
    const ttl = $('ttl');
    const createBtn = $('create-btn');
    const errorEl = $('compose-error');
    const passwordToggle = $('password-toggle');
    const passwordField = $('password-field');
    const passwordInput = $('note-password');
    const passwordVisibilityBtn = $('password-visibility-btn');
    const imageInput = $('note-image');
    const imagePreviewWrap = $('note-image-preview-wrap');
    const imagePreview = $('note-image-preview');
    const removeImageBtn = $('remove-image-btn');
    const createBtnLabel = $('create-btn-label');
    const createBtnSpinner = $('create-btn-spinner');
    const linkInput = $('result-link');
    const copyBtn = $('copy-btn');
    const newBtn = $('new-note-btn');
    let previewUrl = null;
    let copiedTimer;

    function setPasswordProtectionEnabled(enabled) {
      passwordToggle.setAttribute('aria-pressed', String(enabled));
      passwordToggle.textContent = enabled ? 'On' : 'Off';
      passwordField.hidden = !enabled;
      if (!enabled) {
        passwordInput.value = '';
        setPasswordVisible(passwordInput, passwordVisibilityBtn, false);
      } else {
        passwordInput.focus();
      }
    }

    passwordToggle.addEventListener('click', () => {
      setPasswordProtectionEnabled(passwordToggle.getAttribute('aria-pressed') !== 'true');
    });

    passwordVisibilityBtn.addEventListener('click', () => {
      setPasswordVisible(passwordInput, passwordVisibilityBtn, passwordInput.type === 'password');
    });

    submitOnEnter(passwordInput, createBtn);

    imageInput.addEventListener('change', () => {
      errorEl.hidden = true;
      const file = imageInput.files[0];
      if (file && !file.type.startsWith('image/')) {
        showError(errorEl, 'That file is not an image.');
        resetImagePicker();
        return;
      }
      // The size limit is checked on sending, after downscaling, which
      // brings most photos well under it.
      setPreview(file);
    });

    removeImageBtn.addEventListener('click', () => resetImagePicker());

    function setPreview(file) {
      if (previewUrl) URL.revokeObjectURL(previewUrl);
      previewUrl = file ? URL.createObjectURL(file) : null;
      if (previewUrl) imagePreview.src = previewUrl;
      else imagePreview.removeAttribute('src');
      imagePreviewWrap.hidden = !file;
    }

    function resetImagePicker() {
      imageInput.value = '';
      setPreview(null);
    }

    createBtn.addEventListener('click', async () => {
      const text = input.value;
      const imageFile = imageInput.files[0];
      // Read once: changing it mid-upload mustn't give the image a different
      // expiry from its note.
      const ttlValue = ttl.value;
      errorEl.hidden = true;

      if (!text.trim() && !imageFile) {
        showError(errorEl, 'Write something or attach an image first.');
        return;
      }
      if (new TextEncoder().encode(text).length > MAX_NOTE_BYTES) {
        showError(errorEl, `This note is too long (max ${MAX_NOTE_BYTES / 1000} KB).`);
        return;
      }

      const usePassword = passwordToggle.getAttribute('aria-pressed') === 'true';
      const password = passwordInput.value;

      if (usePassword && !password) {
        showError(errorEl, 'Enter a password, or turn password protection off.');
        return;
      }

      createBtn.disabled = true;
      createBtnSpinner.hidden = false;

      try {
        let imageBytes;
        if (imageFile) {
          createBtnLabel.textContent = 'Preparing image…';
          const uploadFile = await prepareImage(imageFile);
          if (uploadFile.size > MAX_IMAGE_BYTES) {
            throw new Error(`Image is too large (max ${MAX_IMAGE_BYTES / 1024 / 1024}MB).`);
          }
          imageBytes = await uploadFile.arrayBuffer();
        }

        createBtnLabel.textContent = 'Encrypting…';
        const {
          ciphertextB64,
          ivB64,
          keyFragment,
          password: passwordMeta,
          key,
        } = await SendNoteCrypto.encrypt(text, usePassword ? password : undefined);

        let imageMeta;
        if (imageBytes) {
          const { ciphertext: imageCiphertext, ivB64: imageIvB64 } = await SendNoteCrypto.encryptBytes(imageBytes, key);

          createBtnLabel.textContent = 'Uploading image… 0%';
          const { pathname } = await uploadWithProgress(
            `/api/images?burn=${ttlValue === 'burn' ? '1' : '0'}`,
            imageCiphertext,
            (fraction) => {
              createBtnLabel.textContent = `Uploading image… ${Math.round(fraction * 100)}%`;
            }
          );
          imageMeta = { pathname, iv: imageIvB64 };
        }

        createBtnLabel.textContent = 'Creating link…';

        const res = await request('/api/notes', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            ciphertext: ciphertextB64,
            iv: ivB64,
            ttl: ttlValue,
            ...(passwordMeta ? { password: passwordMeta } : {}),
            ...(imageMeta ? { image: imageMeta } : {}),
          }),
        });

        if (!res.ok) {
          const body = await res.json().catch(() => ({}));
          throw new Error(body.error || 'Failed to create note.');
        }

        const { id } = await res.json();
        const link = passwordMeta
          ? `${location.origin}/n/${id}?p=1`
          : `${location.origin}/n/${id}#${keyFragment}`;

        input.value = '';
        input.hidden = true;
        setPasswordProtectionEnabled(false);
        resetImagePicker();
        composeSection.hidden = true;
        showResult(link, ttlValue, Boolean(passwordMeta));
        copyBtn.focus();
      } catch (err) {
        showError(errorEl, err.message || 'Something went wrong.');
      } finally {
        createBtn.disabled = false;
        createBtnSpinner.hidden = true;
        createBtnLabel.textContent = 'Encrypt & create link';
      }
    });

    copyBtn.addEventListener('click', async () => {
      try {
        await navigator.clipboard.writeText(linkInput.value);
      } catch {
        // No clipboard access (plain http, denied permission): select the
        // link so it can be copied by hand.
        linkInput.focus();
        linkInput.select();
        return;
      }
      copyBtn.textContent = 'Copied';
      clearTimeout(copiedTimer);
      copiedTimer = setTimeout(() => (copyBtn.textContent = 'Copy'), 1500);
    });

    newBtn.addEventListener('click', () => {
      resultSection.hidden = true;
      linkInput.value = '';
      composeSection.hidden = false;
      input.hidden = false;
      input.focus();
    });
  }

  function showResult(link, ttlValue, passwordProtected) {
    resultSection.hidden = false;
    $('result-link').value = link;
    const expiryText =
      ttlValue === 'burn'
        ? 'This link works exactly once, then the note is deleted. Unopened, it expires after 7 days.'
        : `This link works until it expires (${ttlLabel(ttlValue)}).`;
    $('result-note').textContent = passwordProtected
      ? `${expiryText} You'll need to share the password separately.`
      : expiryText;
  }

  function ttlLabel(v) {
    return { '1h': '1 hour', '1d': '1 day', '7d': '7 days' }[v] || v;
  }

  function initReveal(id) {
    revealSection.hidden = false;

    const keyFragment = location.hash.slice(1);
    const noteKey = SendNoteCrypto.keyFromFragment(keyFragment);
    const hasPassword = new URLSearchParams(location.search).get('p') === '1';
    const gate = $('reveal-gate');
    const content = $('reveal-content');
    const revealBtn = $('reveal-btn');
    const revealBtnLabel = $('reveal-btn-label');
    const revealBtnSpinner = $('reveal-btn-spinner');
    const revealedText = $('revealed-text');
    const revealedImage = $('revealed-image');
    const revealedImageLoading = $('revealed-image-loading');
    const statusEl = $('reveal-status');
    const errorEl = $('reveal-error');
    const passwordField = $('reveal-password-field');
    const passwordInput = $('reveal-password');
    const passwordHint = $('reveal-password-hint');
    const passwordVisibilityBtn = $('reveal-password-visibility-btn');
    // A timed note survives being fetched, so after a wrong password a retry
    // only has to decrypt again.
    let note;

    if (!hasPassword && !noteKey) {
      showError(
        errorEl,
        keyFragment
          ? 'This link is incomplete or damaged, so it cannot be opened. Ask the sender for the full link.'
          : 'This link is missing its decryption key and cannot be opened.'
      );
      gate.hidden = true;
      return;
    }

    if (hasPassword) {
      passwordField.hidden = false;
      passwordHint.hidden = false;
      passwordVisibilityBtn.addEventListener('click', () => {
        setPasswordVisible(passwordInput, passwordVisibilityBtn, passwordInput.type === 'password');
      });
      submitOnEnter(passwordInput, revealBtn);
    }

    revealBtn.addEventListener('click', async () => {
      const password = hasPassword ? passwordInput.value : '';
      if (hasPassword && !password) {
        showError(errorEl, 'Enter the password for this note.');
        return;
      }

      errorEl.hidden = true;
      revealBtn.disabled = true;
      revealBtnLabel.textContent = 'Loading…';
      revealBtnSpinner.hidden = false;

      try {
        if (!note) {
          const res = await request(`/api/notes/${encodeURIComponent(id)}`);
          if (res.status === 404) {
            showError(errorEl, 'This note is gone — already read, expired, or the link is wrong.');
            gate.hidden = true;
            return;
          }
          const body = await res.json().catch(() => ({}));
          if (!res.ok) throw new Error(body.error || 'Failed to load note.');
          note = body;
        }
        await reveal(password);
      } catch (err) {
        // Nothing was fetched (offline, rate-limited), so the gate stays up
        // for another try.
        showError(errorEl, err.message || 'Failed to load note.');
      } finally {
        revealBtn.disabled = false;
        revealBtnLabel.textContent = 'View note';
        revealBtnSpinner.hidden = true;
      }
    });

    async function reveal(password) {
      let plaintext, key;
      try {
        ({ plaintext, key } = note.password
          ? await SendNoteCrypto.decryptWithPassword(
              note.ciphertext,
              note.iv,
              password,
              note.password.salt,
              note.password.iterations
            )
          : await SendNoteCrypto.decrypt(note.ciphertext, note.iv, noteKey));
      } catch {
        if (note.password && !note.burnAfterRead) {
          showError(errorEl, 'Incorrect password.');
          passwordInput.focus();
          passwordInput.select();
          return;
        }
        showError(
          errorEl,
          note.password
            ? 'Incorrect password. This note could only be opened once, so it is gone now.'
            : 'Failed to decrypt this note — the link may be broken.'
        );
        gate.hidden = true;
        return;
      }

      revealedText.textContent = plaintext;
      revealedText.hidden = !plaintext;
      statusEl.textContent = note.burnAfterRead
        ? 'This note has been destroyed. It cannot be viewed again.'
        : 'This note will still expire on its own.';
      gate.hidden = true;
      content.hidden = false;
      content.focus();

      // Strip the key from the address bar so it can't linger in history/screenshots.
      history.replaceState(null, '', location.pathname);

      // The note text is already revealed at this point, so a failure here
      // (unlike above) shouldn't re-trigger the gate or an "incorrect
      // password" message — just report the image separately.
      if (note.image) {
        revealedImageLoading.hidden = false;
        try {
          const imgRes = await fetch(`/api/images?p=${encodeURIComponent(note.image.pathname)}`);
          if (!imgRes.ok) throw new Error();
          const encryptedBytes = await imgRes.arrayBuffer();
          const decryptedBytes = await SendNoteCrypto.decryptBytes(encryptedBytes, note.image.iv, key);
          revealedImage.src = URL.createObjectURL(new Blob([decryptedBytes]));
          revealedImage.hidden = false;
        } catch {
          showError(errorEl, 'Failed to load the attached image.');
        } finally {
          revealedImageLoading.hidden = true;
        }
      }
    }
  }

  function setPasswordVisible(input, button, visible) {
    input.type = visible ? 'text' : 'password';
    button.textContent = visible ? 'Hide' : 'Show';
  }

  // These fields aren't in a <form>, so Enter doesn't submit them by itself.
  function submitOnEnter(field, button) {
    field.addEventListener('keydown', (event) => {
      if (event.key === 'Enter' && !event.isComposing) {
        event.preventDefault();
        button.click();
      }
    });
  }

  function showError(el, message) {
    el.textContent = message;
    el.hidden = false;
  }
})();
