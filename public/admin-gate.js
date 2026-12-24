(function () {
  const overlay = document.getElementById('adminGateOverlay');
  const form = document.getElementById('adminGateForm');
  const input = document.getElementById('adminPasswordInput');
  const errorEl = document.getElementById('adminGateError');
  const submitBtn = document.getElementById('adminGateSubmit');
  const lockBtn = document.getElementById('adminLockBtn');

  function showGate(showLockButton) {
    overlay.classList.remove('hidden');
    document.body.style.overflow = 'hidden';
    if (lockBtn) lockBtn.classList.toggle('hidden', !showLockButton);
    setTimeout(() => {
      if (input) input.focus();
    }, 50);
  }

  function hideGate(showLockButton) {
    overlay.classList.add('hidden');
    document.body.style.overflow = '';
    if (lockBtn) lockBtn.classList.toggle('hidden', !showLockButton);
  }

  async function checkSession() {
    try {
      const res = await fetch('/api/admin/session', {
        credentials: 'same-origin',
        cache: 'no-store'
      });
      if (!res.ok) {
        showGate(false);
        return;
      }
      const data = await res.json();
      if (!data.required) {
        hideGate(false);
      } else if (data.authenticated) {
        hideGate(true);
      } else {
        showGate(false);
      }
    } catch (_) {
      showGate(false);
    }
  }

  form.addEventListener('submit', async (e) => {
    e.preventDefault();
    const password = input.value;
    if (!password) {
      errorEl.textContent = 'Enter your password to continue.';
      input.focus();
      return;
    }

    errorEl.textContent = '';
    submitBtn.disabled = true;
    submitBtn.textContent = 'Signing in…';

    try {
      const res = await fetch('/api/admin/login', {
        method: 'POST',
        credentials: 'same-origin',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ password })
      });
      const data = await res.json().catch(() => ({}));
      if (res.ok && data.success) {
        input.value = '';
        hideGate(true);
        window.location.reload();
      } else {
        errorEl.textContent = data.error || 'Incorrect password. Please try again.';
        input.select();
        input.focus();
      }
    } catch (_) {
      errorEl.textContent = 'Network error. Please try again.';
    } finally {
      submitBtn.disabled = false;
      submitBtn.textContent = 'Sign In';
    }
  });

  if (lockBtn) {
    lockBtn.addEventListener('click', async () => {
      try {
        await fetch('/api/admin/logout', { method: 'POST', credentials: 'same-origin' });
      } finally {
        window.location.reload();
      }
    });
  }

  checkSession();
})();
