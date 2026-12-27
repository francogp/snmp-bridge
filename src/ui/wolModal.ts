/**
 * Native `<dialog>` Wake-on-LAN confirmation modal backed by `@francogp/auditor/modals`
 * stack state (`createModalStack`), Top Layer focus management, and WAAPI motion.
 */
import {
  createModalStack,
  createWaapiModalDriver,
  type ModalAnimationDriver
} from '@francogp/auditor/modals';

import type { TopologyNode, WolResult } from '../shared/types.ts';
import { formatPortStatus } from './detailLabels.ts';
import { createFaIconSvg, FA_ALERT_ICONS } from './deviceIcons.ts';
import { hEl } from './svgDom.ts';

export class WolHttpError extends Error {
  public readonly status: number;

  public constructor(status: number, message: string) {
    super(message);
    this.name = 'WolHttpError';
    this.status = status;
  }
}

export interface WolConfirmModalOptions {
  readonly root: HTMLElement;
  readonly node: TopologyNode;
  readonly onConfirm: (nodeId: string) => Promise<WolResult>;
}

const MODAL_ICON_SIZE = 16;
const WARN_ICON_SIZE = 14;
const TITLE_ID = 'sb-wol-dialog-title';
const STATUS_EMPTY_TEXT = '';
const HTTP_BAD_REQUEST = 400;
const HTTP_FORBIDDEN = 403;
const HTTP_NOT_FOUND = 404;
const HTTP_CONFLICT = 409;
const HTTP_UNSUPPORTED_MEDIA_TYPE = 415;
const HTTP_TOO_MANY_REQUESTS = 429;
const HTTP_BAD_GATEWAY = 502;

const wolModalStack = createModalStack<'WolConfirm'>({
  defaultSingletonPolicy: 'ignore-new',
  animatedClose: false
});

let uidCounter = 0;

function nextDialogTitleId(): string {
  uidCounter += 1;
  return `${TITLE_ID}-${String(uidCounter)}`;
}

function isReducedMotionPreferred(): boolean {
  if (typeof globalThis.matchMedia !== 'function') return false;
  return globalThis.matchMedia('(prefers-reduced-motion: reduce)').matches;
}

function resolveWolErrorMessage(err: unknown): string {
  if (err instanceof WolHttpError) {
    switch (err.status) {
      case HTTP_BAD_REQUEST:
        return 'La MAC del equipo no es válida para Wake-on-LAN.';
      case HTTP_FORBIDDEN:
        return 'Wake-on-LAN no está habilitado o fue rechazado por seguridad.';
      case HTTP_NOT_FOUND:
        return 'El equipo ya no existe en la topología.';
      case HTTP_CONFLICT:
        return 'El equipo ya está encendido y conectado.';
      case HTTP_UNSUPPORTED_MEDIA_TYPE:
        return 'Formato de solicitud inválido (se requiere JSON).';
      case HTTP_TOO_MANY_REQUESTS:
        return err.message || 'Esperá unos segundos antes de reenviar el Magic Packet.';
      case HTTP_BAD_GATEWAY:
        return 'Error del servidor al emitir el paquete UDP Wake-on-LAN.';
      default:
        return err.message || `Error HTTP ${String(err.status)} al enviar Wake-on-LAN.`;
    }
  }
  if (err instanceof Error && err.message) return err.message;
  return 'Error de red al enviar el Magic Packet.';
}

function appendKvRow(list: HTMLElement, label: string, value: string, mono = false): void {
  const dt = hEl('dt', 'sb-wol-kv-label', label);
  const dd = hEl('dd', mono ? 'sb-wol-kv-value sb-wol-mono' : 'sb-wol-kv-value', value);
  list.append(dt, dd);
}

function formatPhysicalLinkLabel(node: TopologyNode): string {
  const ap = node.anchored_port;
  if (!ap) return 'Sin puerto anclado';
  const statusLabel = formatPortStatus(ap.port_status);
  if (ap.port_status === 'down') return `${statusLabel} (sin enlace)`;
  if (ap.port_status === 'up') {
    const spd =
      ap.port_speed_mbps !== null && ap.port_speed_mbps > 0
        ? ` · ${String(Math.round(ap.port_speed_mbps))} Mbps`
        : '';
    return `${statusLabel}${spd}`;
  }
  return statusLabel;
}

function runEnterAnimation(
  dialog: HTMLDialogElement,
  modalUid: string
): ModalAnimationDriver | null {
  if (isReducedMotionPreferred()) return null;
  const driver = createWaapiModalDriver();
  driver.animateOpen({
    modalUid,
    elements: { panel: dialog, container: dialog },
    preset: wolModalStack.getDefaultMotionPreset(),
    onComplete: () => {}
  });
  return driver;
}

export function openWolConfirmModal(opts: WolConfirmModalOptions): Promise<boolean> {
  const openResult = wolModalStack.tryOpen({
    kind: 'WolConfirm',
    singletonPolicy: 'ignore-new'
  });
  if (!openResult.created) {
    return Promise.resolve(false);
  }
  const modalUid = openResult.entry.modalUid;
  const doc = opts.root.ownerDocument;
  const titleId = nextDialogTitleId();
  const dialog = doc.createElement('dialog');
  dialog.className = 'sb-wol-dialog';
  dialog.setAttribute('aria-labelledby', titleId);
  dialog.setAttribute('closedby', 'any');

  const header = hEl('div', 'sb-wol-header');
  const titleIcon = createFaIconSvg(FA_ALERT_ICONS.fanStopped, {
    size: MODAL_ICON_SIZE,
    ariaHidden: true
  });
  titleIcon.classList.add('sb-wol-title-icon');
  const heading = hEl('h1', 'sb-wol-title', `Despertar ${opts.node.name}`);
  heading.id = titleId;
  header.append(titleIcon, heading);

  const body = hEl('div', 'sb-wol-body');
  const dl = doc.createElement('dl');
  dl.className = 'sb-wol-kv';
  appendKvRow(dl, 'Equipo / IP', opts.node.ip ?? 'Sin IP asignada', Boolean(opts.node.ip));
  appendKvRow(dl, 'MAC', opts.node.mac ?? '—', true);
  appendKvRow(dl, 'Puerto anclado', opts.node.anchored_port?.port_label ?? 'Sin ancla automática');
  appendKvRow(dl, 'Enlace físico', formatPhysicalLinkLabel(opts.node));
  body.appendChild(dl);

  if (opts.node.anchored_port?.port_status === 'down') {
    const warn = hEl('div', 'sb-wol-warning');
    const warnIcon = createFaIconSvg(FA_ALERT_ICONS.ipConflict, {
      size: WARN_ICON_SIZE,
      ariaHidden: true
    });
    const warnText = hEl(
      'span',
      '',
      'Sin enlace físico en el puerto — puede que el equipo esté desenchufado o con ErP activo.'
    );
    warn.append(warnIcon, warnText);
    body.appendChild(warn);
  }

  const statusEl = hEl('p', 'sb-wol-status', STATUS_EMPTY_TEXT);
  statusEl.setAttribute('role', 'status');
  statusEl.setAttribute('aria-live', 'polite');

  const alertEl = hEl('p', 'sb-wol-alert', STATUS_EMPTY_TEXT);
  alertEl.setAttribute('role', 'alert');
  alertEl.style.visibility = 'hidden';

  const footer = hEl('div', 'sb-wol-actions');
  const cancelBtn = hEl('button', 'sb-btn sb-wol-btn sb-wol-btn-cancel', 'Cancelar');
  cancelBtn.id = 'sb-wol-cancel';
  cancelBtn.type = 'button';
  cancelBtn.setAttribute('autofocus', '');
  const confirmBtn = hEl('button', 'sb-btn sb-wol-btn sb-wol-btn-confirm', 'Enviar Magic Packet');
  confirmBtn.id = 'sb-wol-confirm';
  confirmBtn.type = 'button';
  footer.append(cancelBtn, confirmBtn);

  dialog.append(header, body, statusEl, alertEl, footer);
  opts.root.appendChild(dialog);

  let sending = false;
  let confirmed = false;
  let pointerDownOutside = false;
  let driver: ModalAnimationDriver | null = null;

  const isOutsideDialog = (ev: PointerEvent): boolean => {
    const rect = dialog.getBoundingClientRect();
    return (
      ev.clientX < rect.left ||
      ev.clientX > rect.right ||
      ev.clientY < rect.top ||
      ev.clientY > rect.bottom
    );
  };

  const setSendingState = (busy: boolean): void => {
    sending = busy;
    dialog.setAttribute('closedby', busy ? 'none' : 'any');
    cancelBtn.disabled = busy;
    confirmBtn.disabled = busy;
    confirmBtn.textContent = busy ? 'Enviando…' : 'Enviar Magic Packet';
    if (busy) {
      alertEl.textContent = '';
      alertEl.style.visibility = 'hidden';
      statusEl.textContent = 'Enviando paquete Magic Packet…';
    } else if (!confirmed) {
      statusEl.textContent = '';
    }
  };

  const onCancel = (ev: Event): void => {
    if (sending) ev.preventDefault();
  };

  const onPointerDown = (ev: PointerEvent): void => {
    pointerDownOutside = !sending && isOutsideDialog(ev);
  };

  const onPointerUp = (ev: PointerEvent): void => {
    const shouldDismiss = pointerDownOutside && !sending && isOutsideDialog(ev);
    pointerDownOutside = false;
    if (shouldDismiss && dialog.open) dialog.close('backdrop');
  };

  const onCancelClick = (): void => {
    if (!sending && dialog.open) dialog.close('cancel');
  };

  const onConfirmClick = (): void => {
    if (sending) return;
    setSendingState(true);
    void opts
      .onConfirm(opts.node.id)
      .then((res) => {
        if (res.ok) {
          confirmed = true;
          statusEl.textContent = `Paquete enviado a ${res.broadcast_addr}.`;
          setSendingState(false);
          if (dialog.open) dialog.close('confirm');
          return;
        }
        setSendingState(false);
        alertEl.textContent = 'El servidor no confirmó el envío del paquete.';
        alertEl.style.visibility = 'visible';
      })
      .catch((err: unknown) => {
        setSendingState(false);
        alertEl.textContent = resolveWolErrorMessage(err);
        alertEl.style.visibility = 'visible';
      });
  };

  const onClose = (): void => {
    dialog.returnValue = '';
    driver?.cleanup?.(modalUid);
    dialog.removeEventListener('cancel', onCancel);
    dialog.removeEventListener('pointerdown', onPointerDown);
    dialog.removeEventListener('pointerup', onPointerUp);
    cancelBtn.removeEventListener('click', onCancelClick);
    confirmBtn.removeEventListener('click', onConfirmClick);
    dialog.removeEventListener('close', onClose);
    dialog.remove();
    wolModalStack.forceClose(modalUid, confirmed ? 'programmatic' : 'close-button');
  };

  dialog.addEventListener('cancel', onCancel);
  dialog.addEventListener('pointerdown', onPointerDown);
  dialog.addEventListener('pointerup', onPointerUp);
  cancelBtn.addEventListener('click', onCancelClick);
  confirmBtn.addEventListener('click', onConfirmClick);
  dialog.addEventListener('close', onClose);

  try {
    dialog.showModal();
    cancelBtn.focus();
    driver = runEnterAnimation(dialog, modalUid);
  } catch {
    onClose();
    return Promise.resolve(false);
  }

  return wolModalStack.waitForClose(modalUid).then(() => confirmed);
}
