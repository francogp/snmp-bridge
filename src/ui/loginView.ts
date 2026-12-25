/**
 * Option B — NOC Split Telemetry login view (pure DOM, zero innerHTML, Trusted Types safe).
 * Collapses cleanly to a single form-first column on mobile (< 768px) and embedded (?embed=1) views.
 */
import { hEl, svgEl } from './svgDom.ts';

export interface LoginViewOptions {
  readonly siteName: string;
  readonly embed: boolean;
  readonly publicViewerEnabled: boolean;
  readonly initialNotice?: string;
  readonly onSubmit: (username: string, password: string) => Promise<void>;
  readonly onCancelToViewer?: () => void;
}

export interface LoginViewHandle {
  readonly element: HTMLElement;
  readonly setError: (message: string, field?: 'username' | 'password') => void;
  readonly setBusy: (busy: boolean) => void;
  readonly focus: () => void;
  readonly destroy: () => void;
}

const BRAND_ICON_SIZE = 28;
const EYE_ICON_SIZE = 18;
const LOCK_ICON_SIZE = 14;
const LOGO_VIEW_SIZE = 32;
const LOGO_RX = 8;
const LOGO_CENTER = 16;
const LOGO_TOP_Y = 9;
const LOGO_BOT_Y = 23;
const LOGO_NODE_R = 3;
const EYE_SLASH_END = 23;
const EYE_CENTER = 12;
const EYE_PUPIL_R = 3;
const LOCK_BODY_X = 3;
const LOCK_BODY_Y = 11;
const LOCK_BODY_W = 18;
const LOCK_BODY_H = 11;
const LOCK_BODY_RX = 2;

function buildBrandLogo(): SVGSVGElement {
  const svg = svgEl('svg', {
    width: BRAND_ICON_SIZE,
    height: BRAND_ICON_SIZE,
    viewBox: '0 0 32 32',
    fill: 'none',
    'aria-hidden': 'true'
  });
  svg.classList.add('sb-login-logo');
  svg.append(
    svgEl('rect', {
      width: LOGO_VIEW_SIZE,
      height: LOGO_VIEW_SIZE,
      rx: LOGO_RX,
      fill: 'var(--sb-blue)'
    }),
    svgEl('circle', { cx: LOGO_CENTER, cy: LOGO_TOP_Y, r: LOGO_NODE_R, fill: '#fff' }),
    svgEl('circle', { cx: LOGO_TOP_Y, cy: LOGO_BOT_Y, r: LOGO_NODE_R, fill: '#fff' }),
    svgEl('circle', { cx: LOGO_BOT_Y, cy: LOGO_BOT_Y, r: LOGO_NODE_R, fill: '#fff' }),
    svgEl('path', {
      d: 'M16 12v4M16 16l-7 4M16 16l7 4',
      stroke: '#fff',
      'stroke-width': 2,
      'stroke-linecap': 'round'
    })
  );
  return svg;
}

function buildEyeIcon(visible: boolean): SVGSVGElement {
  const svg = svgEl('svg', {
    width: EYE_ICON_SIZE,
    height: EYE_ICON_SIZE,
    viewBox: '0 0 24 24',
    fill: 'none',
    stroke: 'currentColor',
    'stroke-width': 1.75,
    'stroke-linecap': 'round',
    'stroke-linejoin': 'round',
    'aria-hidden': 'true'
  });
  if (visible) {
    svg.append(
      svgEl('path', {
        d: 'M17.94 17.94A10.07 10.07 0 0 1 12 20c-7 0-11-8-11-8a18.45 18.45 0 0 1 5.06-5.94'
      }),
      svgEl('path', {
        d: 'M9.9 4.24A9.12 9.12 0 0 1 12 4c7 0 11 8 11 8a18.5 18.5 0 0 1-2.16 3.19'
      }),
      svgEl('line', { x1: 1, y1: 1, x2: EYE_SLASH_END, y2: EYE_SLASH_END })
    );
  } else {
    svg.append(
      svgEl('path', { d: 'M1 12s4-8 11-8 11 8 11 8-4 8-11 8-11-8-11-8z' }),
      svgEl('circle', { cx: EYE_CENTER, cy: EYE_CENTER, r: EYE_PUPIL_R })
    );
  }
  return svg;
}

function buildLockIcon(): SVGSVGElement {
  const svg = svgEl('svg', {
    width: LOCK_ICON_SIZE,
    height: LOCK_ICON_SIZE,
    viewBox: '0 0 24 24',
    fill: 'none',
    stroke: 'currentColor',
    'stroke-width': 2,
    'stroke-linecap': 'round',
    'stroke-linejoin': 'round',
    'aria-hidden': 'true'
  });
  svg.classList.add('sb-login-meta-icon');
  svg.append(
    svgEl('rect', {
      x: LOCK_BODY_X,
      y: LOCK_BODY_Y,
      width: LOCK_BODY_W,
      height: LOCK_BODY_H,
      rx: LOCK_BODY_RX,
      ry: LOCK_BODY_RX
    }),
    svgEl('path', { d: 'M7 11V7a5 5 0 0 1 10 0v4' })
  );
  return svg;
}

function buildRoleInfoCard(badgeCls: string, badgeText: string, descText: string): HTMLElement {
  const card = hEl('div', 'sb-login-role-card');
  const badge = hEl('span', `sb-login-role-pill ${badgeCls}`, badgeText);
  const desc = hEl('span', 'sb-login-role-desc', descText);
  card.append(badge, desc);
  return card;
}

function buildBrandPanel(siteName: string): HTMLElement {
  const panel = hEl('section', 'sb-login-brand');
  panel.setAttribute('aria-label', 'Información de acceso');

  const top = hEl('div', 'sb-login-brand-head');
  const brandMeta = hEl('div', 'sb-login-brand-meta');
  brandMeta.append(
    hEl('div', 'sb-login-eyebrow', 'SNMP Bridge'),
    hEl('div', 'sb-login-site', `${siteName} · NOC`)
  );
  top.append(buildBrandLogo(), brandMeta);

  const mid = hEl('div', 'sb-login-brand-body');
  const headline = hEl('h2', 'sb-login-headline', 'Monitoreo de topología LAN en tiempo real');
  const subtitle = hEl(
    'p',
    'sb-login-copy',
    'Acceso segmentado por perfil sobre red local sin exponer telemetría a usuarios no autenticados.'
  );
  const roles = hEl('div', 'sb-login-roles');
  roles.append(
    buildRoleInfoCard(
      'sb-role-badge-admin',
      'Admin',
      'Editar alias, alertas, Wake-on-LAN, configuración y refresco manual.'
    ),
    buildRoleInfoCard(
      'sb-role-badge-viewer',
      'Visualizador',
      'Inspección en vivo del mapa, alertas activas e histórico en solo lectura.'
    )
  );
  mid.append(headline, subtitle, roles);

  const footer = hEl(
    'div',
    'sb-login-brand-foot',
    'Red protegida · Política CIDR + Sesión HttpOnly (7 días)'
  );
  panel.append(top, mid, footer);
  return panel;
}

export function createLoginView(options: LoginViewOptions): LoginViewHandle {
  const root = hEl('main', `sb-login-root${options.embed ? ' sb-login-embed' : ''}`);
  const grid = hEl('div', `sb-login-split${options.embed ? ' sb-login-single' : ''}`);

  if (!options.embed) {
    grid.appendChild(buildBrandPanel(options.siteName));
  }

  const formCol = hEl('section', 'sb-login-form-col');
  const formWrap = hEl('div', 'sb-login-form-wrap');

  const compactBrand = hEl('div', 'sb-login-compact-brand');
  compactBrand.append(buildBrandLogo(), hEl('span', 'sb-login-site', `${options.siteName} · NOC`));

  const formHead = hEl('div', 'sb-login-form-head');
  const heading = hEl('h1', 'sb-login-title', 'Iniciar sesión');
  const lead = hEl('p', 'sb-login-copy', 'Ingresá tus credenciales para acceder a la topología.');
  formHead.append(heading, lead);

  const form = hEl('form', 'sb-login-form');
  form.noValidate = true;

  const alertId = 'sb-login-error-msg';
  const alertBox = hEl('div', 'sb-login-alert');
  alertBox.id = alertId;
  alertBox.setAttribute('role', 'alert');
  alertBox.hidden = true;

  const statusBox = hEl('div', 'sb-login-notice');
  statusBox.setAttribute('role', 'status');
  if (options.initialNotice) {
    statusBox.textContent = options.initialNotice;
    statusBox.hidden = false;
  } else {
    statusBox.hidden = true;
  }

  const userGroup = hEl('div', 'sb-login-field');
  const userLabel = hEl('label', 'sb-login-label', 'Usuario');
  userLabel.htmlFor = 'sb-login-username';
  const userInput = hEl('input', 'sb-login-input');
  userInput.id = 'sb-login-username';
  userInput.name = 'username';
  userInput.type = 'text';
  userInput.autocomplete = 'username';
  userInput.spellcheck = false;
  userInput.autocapitalize = 'none';
  userInput.setAttribute('autocorrect', 'off');
  userInput.setAttribute('enterkeyhint', 'next');
  userInput.required = true;
  userInput.placeholder = 'Tu usuario';
  userGroup.append(userLabel, userInput);

  const passGroup = hEl('div', 'sb-login-field');
  const passLabel = hEl('label', 'sb-login-label', 'Contraseña');
  passLabel.htmlFor = 'sb-login-password';
  const passWrap = hEl('div', 'sb-login-pass-wrap');
  const passInput = hEl('input', 'sb-login-input sb-login-input-pass');
  passInput.id = 'sb-login-password';
  passInput.name = 'password';
  passInput.type = 'password';
  passInput.autocomplete = 'current-password';
  passInput.setAttribute('enterkeyhint', 'done');
  passInput.required = true;
  passInput.placeholder = '••••••••••••';

  let showPassword = false;
  const toggleBtn = hEl('button', 'sb-login-toggle-pass');
  toggleBtn.type = 'button';
  toggleBtn.setAttribute('aria-label', 'Mostrar contraseña');
  toggleBtn.setAttribute('aria-pressed', 'false');
  toggleBtn.appendChild(buildEyeIcon(false));
  passWrap.append(passInput, toggleBtn);
  passGroup.append(passLabel, passWrap);

  const submitBtn = hEl('button', 'sb-login-submit', 'Iniciar sesión');
  submitBtn.type = 'submit';

  const metaRow = hEl('div', 'sb-login-meta');
  const expiryNote = hEl('span', 'sb-login-meta-item');
  expiryNote.append(buildLockIcon(), globalThis.document.createTextNode('Sesión activa 7 días'));
  metaRow.append(expiryNote, hEl('span', 'sb-login-meta-item', 'Cookie HttpOnly'));

  form.append(alertBox, statusBox, userGroup, passGroup, submitBtn, metaRow);

  let cancelBtn: HTMLButtonElement | null = null;
  if (options.publicViewerEnabled && options.onCancelToViewer) {
    cancelBtn = hEl('button', 'sb-login-cancel', 'Volver a solo lectura');
    cancelBtn.type = 'button';
    form.appendChild(cancelBtn);
  }

  formWrap.append(compactBrand, formHead, form);
  formCol.appendChild(formWrap);
  grid.appendChild(formCol);
  root.appendChild(grid);

  const clearFieldErrors = (): void => {
    userInput.removeAttribute('aria-invalid');
    userInput.removeAttribute('aria-describedby');
    passInput.removeAttribute('aria-invalid');
    passInput.removeAttribute('aria-describedby');
  };

  const setError = (message: string, field?: 'username' | 'password'): void => {
    statusBox.hidden = true;
    alertBox.textContent = message;
    alertBox.hidden = false;
    clearFieldErrors();
    if (field === 'username') {
      userInput.setAttribute('aria-invalid', 'true');
      userInput.setAttribute('aria-describedby', alertId);
      userInput.focus();
    } else if (field === 'password') {
      passInput.setAttribute('aria-invalid', 'true');
      passInput.setAttribute('aria-describedby', alertId);
      passInput.focus();
    } else {
      userInput.setAttribute('aria-invalid', 'true');
      passInput.setAttribute('aria-invalid', 'true');
      userInput.setAttribute('aria-describedby', alertId);
      passInput.setAttribute('aria-describedby', alertId);
      passInput.focus();
    }
  };

  const setBusy = (busy: boolean): void => {
    submitBtn.disabled = busy;
    submitBtn.setAttribute('aria-busy', busy ? 'true' : 'false');
    submitBtn.textContent = busy ? 'Verificando…' : 'Iniciar sesión';
  };

  const onTogglePass = (): void => {
    showPassword = !showPassword;
    passInput.type = showPassword ? 'text' : 'password';
    toggleBtn.setAttribute('aria-pressed', showPassword ? 'true' : 'false');
    toggleBtn.setAttribute(
      'aria-label',
      showPassword ? 'Ocultar contraseña' : 'Mostrar contraseña'
    );
    toggleBtn.textContent = '';
    toggleBtn.appendChild(buildEyeIcon(showPassword));
    passInput.focus();
  };

  const onFormSubmit = (ev: Event): void => {
    ev.preventDefault();
    const username = userInput.value.trim();
    const password = passInput.value;
    if (!username) {
      setError('Ingresá tu usuario.', 'username');
      return;
    }
    if (!password) {
      setError('Ingresá tu contraseña.', 'password');
      return;
    }
    alertBox.hidden = true;
    clearFieldErrors();
    setBusy(true);
    void options.onSubmit(username, password).finally(() => {
      setBusy(false);
    });
  };

  const onCancelClick = (): void => {
    options.onCancelToViewer?.();
  };

  toggleBtn.addEventListener('click', onTogglePass);
  form.addEventListener('submit', onFormSubmit);
  cancelBtn?.addEventListener('click', onCancelClick);

  return {
    element: root,
    setError,
    setBusy,
    focus: () => userInput.focus(),
    destroy: () => {
      toggleBtn.removeEventListener('click', onTogglePass);
      form.removeEventListener('submit', onFormSubmit);
      cancelBtn?.removeEventListener('click', onCancelClick);
      root.remove();
    }
  };
}
