'use strict';

import { icon } from './icons.js';

let _toastTimer = null;

export function showToast(msg, type = '') {
  const t = document.getElementById('toast');
  if (!t) return;
  t.textContent = msg;
  t.className = 'show ' + (type || '');
  clearTimeout(_toastTimer);
  _toastTimer = setTimeout(() => {
    t.className = '';
  }, 2600);
}

export function promptModal({ title, label, placeholder = '', defaultValue = '', confirmText = 'Create' }) {
  return new Promise((resolve) => {
    const backdrop = document.getElementById('dialogModal');
    const card = document.getElementById('dialogCard');
    card.innerHTML = '';

    const header = document.createElement('div');
    header.className = 'modalHeader';
    const h2 = document.createElement('h2');
    h2.textContent = title;
    const closeBtn = document.createElement('button');
    closeBtn.className = 'btn-ghost btn-icon';
    closeBtn.type = 'button';
    closeBtn.innerHTML = icon('close');
    header.append(h2, closeBtn);

    const field = document.createElement('div');
    field.className = 'modalField';
    if (label) {
      const lab = document.createElement('label');
      lab.textContent = label;
      field.appendChild(lab);
    }
    const input = document.createElement('input');
    input.type = 'text';
    input.className = 'modalInput';
    input.placeholder = placeholder;
    input.value = defaultValue;
    field.appendChild(input);

    const actions = document.createElement('div');
    actions.className = 'modalActions';
    const cancelBtn = document.createElement('button');
    cancelBtn.type = 'button';
    cancelBtn.textContent = 'Cancel';
    const okBtn = document.createElement('button');
    okBtn.type = 'button';
    okBtn.className = 'btn-primary';
    okBtn.textContent = confirmText;
    actions.append(cancelBtn, okBtn);

    card.append(header, field, actions);
    backdrop.classList.add('open');

    const cleanup = (val) => {
      backdrop.classList.remove('open');
      backdrop.onclick = null;
      document.removeEventListener('keydown', onKey);
      resolve(val);
    };

    const submit = () => {
      const v = input.value.trim();
      if (!v) {
        input.focus();
        return;
      }
      cleanup(v);
    };

    const onKey = (e) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        cleanup(null);
      } else if (e.key === 'Enter') {
        e.preventDefault();
        submit();
      }
    };

    closeBtn.onclick = () => cleanup(null);
    cancelBtn.onclick = () => cleanup(null);
    okBtn.onclick = submit;
    backdrop.onclick = (e) => {
      if (e.target === backdrop) cleanup(null);
    };
    document.addEventListener('keydown', onKey);

    requestAnimationFrame(() => {
      input.focus();
      input.select();
    });
  });
}

export function confirmModal({ title, message, confirmText = 'Confirm', danger = false }) {
  return new Promise((resolve) => {
    const backdrop = document.getElementById('dialogModal');
    const card = document.getElementById('dialogCard');
    card.innerHTML = '';

    const header = document.createElement('div');
    header.className = 'modalHeader';
    const h2 = document.createElement('h2');
    h2.textContent = title;
    const closeBtn = document.createElement('button');
    closeBtn.className = 'btn-ghost btn-icon';
    closeBtn.type = 'button';
    closeBtn.innerHTML = icon('close');
    header.append(h2, closeBtn);

    const body = document.createElement('p');
    body.className = 'modalBody';
    body.textContent = message;

    const actions = document.createElement('div');
    actions.className = 'modalActions';
    const cancelBtn = document.createElement('button');
    cancelBtn.type = 'button';
    cancelBtn.textContent = 'Cancel';
    const okBtn = document.createElement('button');
    okBtn.type = 'button';
    okBtn.className = danger ? 'btn-danger' : 'btn-primary';
    okBtn.textContent = confirmText;
    actions.append(cancelBtn, okBtn);

    card.append(header, body, actions);
    backdrop.classList.add('open');

    const cleanup = (val) => {
      backdrop.classList.remove('open');
      backdrop.onclick = null;
      document.removeEventListener('keydown', onKey);
      resolve(val);
    };

    const onKey = (e) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        cleanup(false);
      } else if (e.key === 'Enter') {
        e.preventDefault();
        cleanup(true);
      }
    };

    closeBtn.onclick = () => cleanup(false);
    cancelBtn.onclick = () => cleanup(false);
    okBtn.onclick = () => cleanup(true);
    backdrop.onclick = (e) => {
      if (e.target === backdrop) cleanup(false);
    };
    document.addEventListener('keydown', onKey);

    requestAnimationFrame(() => okBtn.focus());
  });
}

export function choiceModal({ title, message, choices = [] }) {
  return new Promise((resolve) => {
    const backdrop = document.getElementById('dialogModal');
    const card = document.getElementById('dialogCard');
    card.innerHTML = '';

    const header = document.createElement('div');
    header.className = 'modalHeader';
    const h2 = document.createElement('h2');
    h2.textContent = title;
    const closeBtn = document.createElement('button');
    closeBtn.className = 'btn-ghost btn-icon';
    closeBtn.type = 'button';
    closeBtn.innerHTML = icon('close');
    header.append(h2, closeBtn);

    const body = document.createElement('p');
    body.className = 'modalBody';
    body.textContent = message;

    const actions = document.createElement('div');
    actions.className = 'modalActions';

    const cleanup = (val) => {
      backdrop.classList.remove('open');
      backdrop.onclick = null;
      document.removeEventListener('keydown', onKey);
      resolve(val);
    };

    const onKey = (e) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        cleanup(null);
      }
    };

    choices.forEach((ch) => {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.textContent = ch.label;
      if (ch.variant === 'primary') btn.className = 'btn-primary';
      else if (ch.variant === 'danger') btn.className = 'btn-danger';
      btn.onclick = () => cleanup(ch.value);
      actions.appendChild(btn);
    });

    closeBtn.onclick = () => cleanup(null);
    backdrop.onclick = (e) => {
      if (e.target === backdrop) cleanup(null);
    };
    document.addEventListener('keydown', onKey);

    card.append(header, body, actions);
    backdrop.classList.add('open');
  });
}

