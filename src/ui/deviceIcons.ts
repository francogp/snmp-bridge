/**
 * Font Awesome Free Solid v6 inline SVG icon catalog (CC BY 4.0 — https://fontawesome.com/license/free).
 * All icons are constructed via `svgEl()` DOM builders (zero `innerHTML`).
 */
import { type DeviceKind, isDeviceKind } from '../shared/deviceKinds.ts';
import type { TopologyNode } from '../shared/types.ts';
import { svgEl, type SvgAttrKey } from './svgDom.ts';

export interface FaIconDef {
  readonly viewBox: string;
  readonly path: string;
}

const ALERT_ICON_KEYS = [
  'offline',
  'temp',
  'disk',
  'cpu',
  'mem',
  'fan',
  'camera',
  'wifi',
  'crit',
  'warn',
  'heat',
  'stale',
  'pin',
  'disabled'
] as const;

export type AlertIconKey = (typeof ALERT_ICON_KEYS)[number];

export const FA_DEVICE_ICONS: Readonly<Record<DeviceKind, FaIconDef>> = {
  // fa-network-wired (640x512)
  router: {
    viewBox: '0 0 640 512',
    path: 'M256 64H384v64H256V64zM240 0c-26.5 0-48 21.5-48 48v96c0 26.5 21.5 48 48 48h48v32H32c-17.7 0-32 14.3-32 32s14.3 32 32 32h96v32H80c-26.5 0-48 21.5-48 48v96c0 26.5 21.5 48 48 48H240c26.5 0 48-21.5 48-48V368c0-26.5-21.5-48-48-48H192V288H448v32H400c-26.5 0-48 21.5-48 48v96c0 26.5 21.5 48 48 48H560c26.5 0 48-21.5 48-48V368c0-26.5-21.5-48-48-48H512V288h96c17.7 0 32-14.3 32-32s-14.3-32-32-32H352V192h48c26.5 0 48-21.5 48-48V48c0-26.5-21.5-48-48-48H240zM96 448V384H224v64H96zm320-64H544v64H416V384z'
  },
  // fa-ethernet (512x512)
  switch: {
    viewBox: '0 0 512 512',
    path: 'M496 192H480V144c0-26.5-21.5-48-48-48H352V80c0-26.5-21.5-48-48-48H208c-26.5 0-48 21.5-48 48V96H80c-26.5 0-48 21.5-48 48v48H16c-8.8 0-16 7.2-16 16v224c0 26.5 21.5 48 48 48H464c26.5 0 48-21.5 48-48V208c0-8.8-7.2-16-16-16zM96 400H64V336H96v64zm64 0H128V336h32v64zm64 0H192V336h32v64zm64 0H256V336h32v64zm64 0H320V336h32v64zm64 0H384V336h32v64zm64 0H416V336h32v64z'
  },
  // fa-server (512x512)
  server: {
    viewBox: '0 0 512 512',
    path: 'M64 32C28.7 32 0 60.7 0 96v64c0 35.3 28.7 64 64 64H448c35.3 0 64-28.7 64-64V96c0-35.3-28.7-64-64-64H64zm280 72a24 24 0 1 1 0 48 24 24 0 1 1 0-48zm48 24a24 24 0 1 1 48 0 24 24 0 1 1 -48 0zM64 288c-35.3 0-64 28.7-64 64v64c0 35.3 28.7 64 64 64H448c35.3 0 64-28.7 64-64V352c0-35.3-28.7-64-64-64H64zm280 72a24 24 0 1 1 0 48 24 24 0 1 1 0-48zm56 24a24 24 0 1 1 48 0 24 24 0 1 1 -48 0z'
  },
  // fa-database (448x512)
  nas: {
    viewBox: '0 0 448 512',
    path: 'M448 80v48c0 44.2-100.3 80-224 80S0 172.2 0 128V80C0 35.8 100.3 0 224 0S448 35.8 448 80zM393.2 214.7c20.8-7.4 39.9-16.9 54.8-28.6V288c0 44.2-100.3 80-224 80S0 332.2 0 288V186.1c14.9 11.8 34 21.2 54.8 28.6C99.7 230.7 159.5 240 224 240s124.3-9.3 169.2-25.3zM0 346.1c14.9 11.8 34 21.2 54.8 28.6C99.7 390.7 159.5 400 224 400s124.3-9.3 169.2-25.3c20.8-7.4 39.9-16.9 54.8-28.6V432c0 44.2-100.3 80-224 80S0 476.2 0 432V346.1z'
  },
  // fa-cubes (576x512)
  vm: {
    viewBox: '0 0 576 512',
    path: 'M290.8 48.6l78.4 29.7L288 109.5 206.8 78.3l78.4-29.7c1.8-.7 3.8-.7 5.7 0zM136 92.5V204.7c-1.3 .4-2.6 .8-3.9 1.3l-96 36.4C14.4 250.6 0 271.5 0 294.7V413.9c0 22.2 13.1 42.3 33.5 51.3l96 42.2c14.4 6.3 30.7 6.3 45.1 0L288 457.5l113.5 49.9c14.4 6.3 30.7 6.3 45.1 0l96-42.2c20.3-8.9 33.5-29.1 33.5-51.3V294.7c0-23.3-14.4-44.1-36.1-52.4l-96-36.4c-1.3-.5-2.6-.9-3.9-1.3V92.5c0-23.3-14.4-44.1-36.1-52.4l-96-36.4c-12.8-4.8-26.9-4.8-39.7 0l-96 36.4C150.4 48.4 136 69.3 136 92.5zM392 210.6l-82.4 31.2V152.6L392 121v89.6zM154.8 250.9l78.4 29.7L152 311.7 70.8 280.6l78.4-29.7c1.8-.7 3.8-.7 5.7 0zm18.8 204.4V354.8L256 323.2v95.9l-82.4 36.2zM421.2 250.9c1.8-.7 3.8-.7 5.7 0l78.4 29.7L424 311.7l-81.2-31.1 78.4-29.7zM523.2 421.2l-77.6 34.1V354.8L528 323.2v90.7c0 3.2-1.9 6-4.8 7.3z'
  },
  // fa-desktop (576x512)
  pc: {
    viewBox: '0 0 576 512',
    path: 'M64 0C28.7 0 0 28.7 0 64V352c0 35.3 28.7 64 64 64H240l-10.7 32H160c-17.7 0-32 14.3-32 32s14.3 32 32 32H416c17.7 0 32-14.3 32-32s-14.3-32-32-32H346.7L336 416H512c35.3 0 64-28.7 64-64V64c0-35.3-28.7-64-64-64H64zM512 64V288H64V64H512z'
  },
  // fa-laptop (640x512)
  laptop: {
    viewBox: '0 0 640 512',
    path: 'M128 32C92.7 32 64 60.7 64 96V352h64V96H512V352h64V96c0-35.3-28.7-64-64-64H128zM19.2 384C8.6 384 0 392.6 0 403.2C0 445.6 34.4 480 76.8 480H563.2c42.4 0 76.8-34.4 76.8-76.8c0-10.6-8.6-19.2-19.2-19.2H19.2z'
  },
  // fa-mobile-screen-button (384x512)
  phone: {
    viewBox: '0 0 384 512',
    path: 'M16 64C16 28.7 44.7 0 80 0H304c35.3 0 64 28.7 64 64V448c0 35.3-28.7 64-64 64H80c-35.3 0-64-28.7-64-64V64zM224 448a32 32 0 1 0 -64 0 32 32 0 1 0 64 0zM304 64H80V384H304V64z'
  },
  // fa-tablet-screen-button (448x512)
  tablet: {
    viewBox: '0 0 448 512',
    path: 'M64 0C28.7 0 0 28.7 0 64V448c0 35.3 28.7 64 64 64H384c35.3 0 64-28.7 64-64V64c0-35.3-28.7-64-64-64H64zM176 432h96c8.8 0 16 7.2 16 16s-7.2 16-16 16H176c-8.8 0-16-7.2-16-16s7.2-16 16-16zM384 64V384H64V64H384z'
  },
  // fa-tv (640x512)
  tv: {
    viewBox: '0 0 640 512',
    path: 'M64 64V352H576V64H64zM0 64C0 28.7 28.7 0 64 0H576c35.3 0 64 28.7 64 64V352c0 35.3-28.7 64-64 64H64c-35.3 0-64-28.7-64-64V64zM128 448H512c17.7 0 32 14.3 32 32s-14.3 32-32 32H128c-17.7 0-32-14.3-32-32s14.3-32 32-32z'
  },
  // fa-snowflake (448x512)
  ac: {
    viewBox: '0 0 448 512',
    path: 'M224 0c17.7 0 32 14.3 32 32V62.1l15-15c9.4-9.4 24.6-9.4 33.9 0s9.4 24.6 0 33.9l-49 49v70.3l61.4-35.8 17.7-66.1c3.4-12.8 16.6-20.4 29.4-17s20.4 16.6 17 29.4l-5.2 19.3 23.6-13.8c15.2-8.9 34.8-3.8 43.7 11.4s3.8 34.8-11.4 43.7l-23.6 13.8 19.3 5.2c12.8 3.4 20.4 16.6 17 29.4s-16.6 20.4-29.4 17l-66.1-17.7L288 256l60.7 35.4 66.1-17.7c12.8-3.4 26 4.2 29.4 17s-4.2 26-17 29.4l-19.3 5.2 23.6 13.8c15.2 8.9 20.4 28.4 11.4 43.7s-28.4 20.4-43.7 11.4l-23.6-13.8 5.2 19.3c3.4 12.8-4.2 26-17 29.4s-26-4.2-29.4-17l-17.7-66.1L256 311.7V382l49 49c9.4 9.4 9.4 24.6 0 33.9s-24.6 9.4-33.9 0l-15-15V480c0 17.7-14.3 32-32 32s-32-14.3-32-32V449.9l-15 15c-9.4 9.4-24.6 9.4-33.9 0s-9.4-24.6 0-33.9l49-49V311.7l-61.4 35.8-17.7 66.1c-3.4 12.8-16.6 20.4-29.4 17s-20.4-16.6-17-29.4l5.2-19.3-23.6 13.8c-15.2 8.9-34.8 3.8-43.7-11.4s-3.8-34.8 11.4-43.7l23.6-13.8-19.3-5.2c-12.8-3.4-20.4-16.6-17-29.4s16.6-20.4 29.4-17l66.1 17.7L160 256 99.3 220.6 33.2 238.3c-12.8 3.4-26-4.2-29.4-17s4.2-26 17-29.4l19.3-5.2-23.6-13.8C1.2 164.1-3.9 144.5 5 129.3s28.4-20.4 43.7-11.4l23.6 13.8-5.2-19.3c-3.4-12.8 4.2-26 17-29.4s26 4.2 29.4 17l17.7 66.1L192 200.3V130L143 81c-9.4-9.4-9.4-24.6 0-33.9s24.6-9.4 33.9 0l15 15V32c0-17.7 14.3-32 32-32z'
  },
  // fa-lightbulb (384x512)
  light: {
    viewBox: '0 0 384 512',
    path: 'M272 384c9.6-31.9 29.5-59.1 49.2-86.2l0 0c5.2-7.1 10.4-14.2 15.4-21.4c19.8-28.5 31.4-63 31.4-100.3C368 78.8 289.2 0 192 0S16 78.8 16 176c0 37.3 11.6 71.9 31.4 100.3c5 7.2 10.2 14.3 15.4 21.4l0 0C82.5 324.9 102.4 352.1 112 384H272zM192 512c44.2 0 80-35.8 80-80V416H112v16c0 44.2 35.8 80 80 80zM112 176c0 8.8-7.2 16-16 16s-16-7.2-16-16c0-61.9 50.1-112 112-112c8.8 0 16 7.2 16 16s-7.2 16-16 16c-44.2 0-80 35.8-80 80z'
  },
  // fa-plug (384x512)
  plug: {
    viewBox: '0 0 384 512',
    path: 'M96 0C78.3 0 64 14.3 64 32v96h64V32c0-17.7-14.3-32-32-32zM288 0c-17.7 0-32 14.3-32 32v96h64V32c0-17.7-14.3-32-32-32zM32 160c-17.7 0-32 14.3-32 32s14.3 32 32 32v32c0 77.4 55 142 128 156.8V480c0 17.7 14.3 32 32 32s32-14.3 32-32V412.8C297 398 352 333.4 352 256V224c17.7 0 32-14.3 32-32s-14.3-32-32-32H32z'
  },
  // fa-volume-high (640x512)
  speaker: {
    viewBox: '0 0 640 512',
    path: 'M533.6 32.5c-10.3-8.4-25.4-6.8-33.8 3.5s-6.8 25.4 3.5 33.8C557.5 113.8 592 180.8 592 256s-34.5 142.2-88.7 186.3c-10.3 8.4-11.8 23.5-3.5 33.8s23.5 11.8 33.8 3.5C598.5 426.7 640 346.2 640 256s-41.5-170.7-106.4-223.5zM473.1 107c-10.3-8.4-25.4-6.8-33.8 3.5s-6.8 25.4 3.5 33.8C475.3 170.7 496 210.9 496 256s-20.7 85.3-53.2 111.8c-10.3 8.4-11.8 23.5-3.5 33.8s23.5 11.8 33.8 3.5c43.2-35.2 70.9-88.9 70.9-149s-27.7-113.8-70.9-149zm-60.5 74.5c-10.3-8.4-25.4-6.8-33.8 3.5s-6.8 25.4 3.5 33.8C393.1 227.6 400 241 400 256s-6.9 28.4-17.7 37.3c-10.3 8.4-11.8 23.5-3.5 33.8s23.5 11.8 33.8 3.5C434.1 312.9 448 286.1 448 256s-13.9-56.9-35.4-74.5zM301.1 34.8C312.6 40 320 51.4 320 64V448c0 12.6-7.4 24-18.9 29.2s-25 3.1-34.4-5.3L131.8 352H64c-35.3 0-64-28.7-64-64V224c0-35.3 28.7-64 64-64h67.8L266.7 40.1c9.4-8.4 22.9-10.4 34.4-5.3z'
  },
  // fa-gamepad (640x512)
  gamepad: {
    viewBox: '0 0 640 512',
    path: 'M192 64C86 64 0 150 0 256S86 448 192 448H448c106 0 192-86 192-192s-86-192-192-192H192zM496 168a40 40 0 1 1 0 80 40 40 0 1 1 0-80zM392 304a40 40 0 1 1 80 0 40 40 0 1 1 -80 0zM168 200c0-13.3 10.7-24 24-24s24 10.7 24 24v32h32c13.3 0 24 10.7 24 24s-10.7 24-24 24H216v32c0 13.3-10.7 24-24 24s-24-10.7-24-24V280H136c-13.3 0-24-10.7-24-24s10.7-24 24-24h32V200z'
  },
  // fa-microchip (512x512)
  iot: {
    viewBox: '0 0 512 512',
    path: 'M176 24c0-13.3-10.7-24-24-24s-24 10.7-24 24V64c-35.3 0-64 28.7-64 64H24c-13.3 0-24 10.7-24 24s10.7 24 24 24H64v56H24c-13.3 0-24 10.7-24 24s10.7 24 24 24H64v56H24c-13.3 0-24 10.7-24 24s10.7 24 24 24H64c0 35.3 28.7 64 64 64v40c0 13.3 10.7 24 24 24s24-10.7 24-24V448h56v40c0 13.3 10.7 24 24 24s24-10.7 24-24V448h56v40c0 13.3 10.7 24 24 24s24-10.7 24-24V448c35.3 0 64-28.7 64-64h40c13.3 0 24-10.7 24-24s-10.7-24-24-24H448V280h40c13.3 0 24-10.7 24-24s-10.7-24-24-24H448V176h40c13.3 0 24-10.7 24-24s-10.7-24-24-24H448c0-35.3-28.7-64-64-64V24c0-13.3-10.7-24-24-24s-24 10.7-24 24V64H280V24c0-13.3-10.7-24-24-24s-24 10.7-24 24V64H176V24zM160 128H352c17.7 0 32 14.3 32 32V352c0 17.7-14.3 32-32 32H160c-17.7 0-32-14.3-32-32V160c0-17.7 14.3-32 32-32zm192 32H160V352H352V160z'
  },
  // fa-car-battery (512x512)
  ups: {
    viewBox: '0 0 512 512',
    path: 'M80 96c0-17.7 14.3-32 32-32h32c17.7 0 32 14.3 32 32v32H336V96c0-17.7 14.3-32 32-32h32c17.7 0 32 14.3 32 32v32h16c35.3 0 64 28.7 64 64V384c0 35.3-28.7 64-64 64H64c-35.3 0-64-28.7-64-64V192c0-35.3 28.7-64 64-64H80V96zm80 144c-13.3 0-24 10.7-24 24s10.7 24 24 24h16v16c0 13.3 10.7 24 24 24s24-10.7 24-24V288h16c13.3 0 24-10.7 24-24s-10.7-24-24-24H224V224c0-13.3-10.7-24-24-24s-24 10.7-24 24v16H160zm176 0c-13.3 0-24 10.7-24 24s10.7 24 24 24h48c13.3 0 24-10.7 24-24s-10.7-24-24-24H336z'
  },
  // fa-print (512x512)
  printer: {
    viewBox: '0 0 512 512',
    path: 'M128 0C92.7 0 64 28.7 64 64v96h64V64H354.7L384 93.3V160h64V93.3c0-17-6.7-33.3-18.7-45.3L400 18.7C388 6.7 371.7 0 354.7 0H128zM384 352v32 64H128V384 368 352H384zm64 32h32c17.7 0 32-14.3 32-32V256c0-35.3-28.7-64-64-64H64c-35.3 0-64 28.7-64 64v96c0 17.7 14.3 32 32 32H64v64c0 35.3 28.7 64 64 64H384c35.3 0 64-28.7 64-64V384zM432 248a24 24 0 1 1 0 48 24 24 0 1 1 0-48z'
  },
  // fa-video (576x512)
  camera: {
    viewBox: '0 0 576 512',
    path: 'M0 128C0 92.7 28.7 64 64 64H320c35.3 0 64 28.7 64 64V384c0 35.3-28.7 64-64 64H64c-35.3 0-64-28.7-64-64V128zM559.1 99.8c10.4 5.6 16.9 16.4 16.9 28.2V384c0 11.8-6.5 22.6-16.9 28.2s-23 5-32.9-1.6l-96-64L416 337.1V320 192 174.9l14.2-9.5 96-64c9.8-6.5 22.4-7.2 32.9-1.6z'
  },
  // fa-hard-drive (512x512)
  nvr: {
    viewBox: '0 0 512 512',
    path: 'M0 96C0 60.7 28.7 32 64 32H448c35.3 0 64 28.7 64 64V280.4c-17-15.2-39.4-24.4-64-24.4H64c-24.6 0-47 9.2-64 24.4V96zM64 288H448c35.3 0 64 28.7 64 64v64c0 35.3-28.7 64-64 64H64c-35.3 0-64-28.7-64-64V352c0-35.3 28.7-64 64-64zM320 416a24 24 0 1 0 0-48 24 24 0 1 0 0 48zm128-24a24 24 0 1 0 -48 0 24 24 0 1 0 48 0z'
  },
  // fa-wifi (640x512)
  ap: {
    viewBox: '0 0 640 512',
    path: 'M54.2 202.9C123.2 136.7 216.8 96 320 96s196.8 40.7 265.8 106.9c12.8 12.2 33 11.8 45.2-.9s11.8-33-.9-45.2C549.7 79.5 440.4 32 320 32S90.3 79.5 9.8 156.7C-2.9 169-3.3 189.2 8.9 202s32.5 13.2 45.2 .9zM320 256c56.8 0 108.6 21.1 148.2 56c13.3 11.7 33.5 10.4 45.2-2.8s10.4-33.5-2.8-45.2C459.8 219.2 393 192 320 192s-139.8 27.2-190.5 72c-13.3 11.7-14.5 31.9-2.8 45.2s31.9 14.5 45.2 2.8c39.5-34.9 91.3-56 148.2-56zm64 160a64 64 0 1 0 -128 0 64 64 0 1 0 128 0z'
  },
  // fa-diagram-project (576x512)
  hub: {
    viewBox: '0 0 576 512',
    path: 'M0 80C0 53.5 21.5 32 48 32h96c26.5 0 48 21.5 48 48V96H384V80c0-26.5 21.5-48 48-48h96c26.5 0 48 21.5 48 48v96c0 26.5-21.5 48-48 48H432c-26.5 0-48-21.5-48-48V160H192v16c0 1.7-.1 3.4-.3 5L272 288h96c26.5 0 48 21.5 48 48v96c0 26.5-21.5 48-48 48H272c-26.5 0-48-21.5-48-48V336c0-1.7 .1-3.4 .3-5L144 224H48c-26.5 0-48-21.5-48-48V80z'
  },
  // fa-globe (512x512)
  wan: {
    viewBox: '0 0 512 512',
    path: 'M352 256c0 22.2-1.2 43.6-3.3 64H163.3c-2.2-20.4-3.3-41.8-3.3-64s1.2-43.6 3.3-64H348.7c2.2 20.4 3.3 41.8 3.3 64zm28.8-64H503.9c5.3 20.5 8.1 41.9 8.1 64s-2.8 43.5-8.1 64H380.8c2.1-20.6 3.2-42 3.2-64s-1.1-43.4-3.2-64zm112.6-32H376.7c-10-63.9-29.8-117.4-55.3-151.6c78.3 20.7 142 77.5 171.9 151.6zm-149.1 0H167.7c6.1-36.4 15.5-68.6 27-94.7c10.5-23.6 22.2-40.7 33.5-51.5C239.4 3.2 248.7 0 256 0s16.6 3.2 27.8 13.8c11.3 10.8 23 27.9 33.5 51.5c11.6 26 20.9 58.2 27 94.7zm-209 0H18.6C48.6 85.9 112.2 29.1 190.6 8.4C165.1 42.6 145.3 96.1 135.3 160zM8.1 192H131.2c-2.1 20.6-3.2 42-3.2 64s1.1 43.4 3.2 64H8.1C2.8 299.5 0 278.1 0 256s2.8-43.5 8.1-64zM194.7 446.6c-11.6-26-20.9-58.2-27-94.6H344.3c-6.1 36.4-15.5 68.6-27 94.6c-10.5 23.6-22.2 40.7-33.5 51.5C272.6 508.8 263.3 512 256 512s-16.6-3.2-27.8-13.8c-11.3-10.8-23-27.9-33.5-51.5zM135.3 352c10 63.9 29.8 117.4 55.3 151.6C112.2 482.9 48.6 426.1 18.6 352H135.3zm358.1 0c-30 74.1-93.6 130.9-171.9 151.6c25.5-34.2 45.2-87.7 55.3-151.6H493.4z'
  },
  // fa-cube (512x512)
  generic: {
    viewBox: '0 0 512 512',
    path: 'M234.5 5.7c13.9-5 29.1-5 43.1 0l192 68.6C495 83.4 512 107.5 512 134.6V377.4c0 27-17 51.2-42.5 60.3l-192 68.6c-13.9 5-29.1 5-43.1 0l-192-68.6C17 428.6 0 404.5 0 377.4V134.6c0-27 17-51.2 42.5-60.3l192-68.6zM256 66L82.3 128 256 190l173.7-62L256 66zm32 368.6l160-57.1v-188L288 246.6v188z'
  }
};

export const FA_ALERT_ICONS: Readonly<Record<AlertIconKey, FaIconDef>> = {
  // fa-ghost (384x512)
  offline: {
    viewBox: '0 0 384 512',
    path: 'M40.1 467.1l-11.2 9c-3.2 2.5-7.1 3.9-11.1 3.9C8 480 0 472 0 462.2V192C0 86 86 0 192 0S384 86 384 192V462.2c0 9.8-8 17.8-17.8 17.8c-4 0-7.9-1.4-11.1-3.9l-11.2-9c-13.4-10.7-32.8-9-44.1 3.9L269.3 506c-3.3 3.8-8.2 6-13.3 6s-9.9-2.2-13.3-6l-26.6-30.5c-12.7-14.6-35.4-14.6-48.2 0L141.3 506c-3.3 3.8-8.2 6-13.3 6s-9.9-2.2-13.3-6L84.2 471c-11.3-12.9-30.7-14.6-44.1-3.9zM160 192a32 32 0 1 0 -64 0 32 32 0 1 0 64 0zm96 32a32 32 0 1 0 0-64 32 32 0 1 0 0 64z'
  },
  // fa-temperature-high (512x512)
  temp: {
    viewBox: '0 0 512 512',
    path: 'M416 0c-52.9 0-96 43.1-96 96s43.1 96 96 96 96-43.1 96-96-43.1-96-96-96zm0 128c-17.7 0-32-14.3-32-32s14.3-32 32-32 32 14.3 32 32-14.3 32-32 32zm-160-16C256 50.1 205.9 0 144 0S32 50.1 32 112V276.5C11.9 299.3 0 329.2 0 362.1 0 444.9 67.1 512 149.9 512 229.8 512 294.7 449.5 299.6 370.8 302.1 334.4 287.1 299.1 256 276.5V112zM144 448c-44.2 0-80-35.8-80-80 0-27.7 14.4-52.1 36.1-66.1L112 294.2V112c0-17.7 14.3-32 32-32s32 14.3 32 32v182.2l11.9 7.7C209.6 315.9 224 340.3 224 368c0 44.2-35.8 80-80 80z'
  },
  // fa-hard-drive (512x512)
  disk: FA_DEVICE_ICONS.nvr,
  // fa-microchip (512x512)
  cpu: {
    viewBox: '0 0 512 512',
    path: 'M176 24c0-13.3-10.7-24-24-24s-24 10.7-24 24V64c-35.3 0-64 28.7-64 64H24c-13.3 0-24 10.7-24 24s10.7 24 24 24H64v56H24c-13.3 0-24 10.7-24 24s10.7 24 24 24H64v56H24c-13.3 0-24 10.7-24 24s10.7 24 24 24H64c0 35.3 28.7 64 64 64v40c0 13.3 10.7 24 24 24s24-10.7 24-24V448h56v40c0 13.3 10.7 24 24 24s24-10.7 24-24V448h56v40c0 13.3 10.7 24 24 24s24-10.7 24-24V448c35.3 0 64-28.7 64-64h40c13.3 0 24-10.7 24-24s-10.7-24-24-24H448V280h40c13.3 0 24-10.7 24-24s-10.7-24-24-24H448V176h40c13.3 0 24-10.7 24-24s-10.7-24-24-24H448c0-35.3-28.7-64-64-64V24c0-13.3-10.7-24-24-24s-24 10.7-24 24V64H280V24c0-13.3-10.7-24-24-24s-24 10.7-24 24V64H176V24zM160 128H352c17.7 0 32 14.3 32 32V352c0 17.7-14.3 32-32 32H160c-17.7 0-32-14.3-32-32V160c0-17.7 14.3-32 32-32zm192 32H160V352H352V160z'
  },
  // fa-memory (576x512)
  mem: {
    viewBox: '0 0 576 512',
    path: 'M64 64C28.7 64 0 92.7 0 128V320v64c0 35.3 28.7 64 64 64H80c8.8 0 16-7.2 16-16V384h32v48c0 8.8 7.2 16 16 16H272c8.8 0 16-7.2 16-16V384h32v48c0 8.8 7.2 16 16 16H464c8.8 0 16-7.2 16-16V384h32v48c0 8.8 7.2 16 16 16h16c35.3 0 64-28.7 64-64V320 128c0-35.3-28.7-64-64-64H64zm64 96v96H80V160h48zm96 0v96H176V160h48zm96 0v96H272V160h48zm96 0v96H368V160h48zm96 0v96H464V160h48z'
  },
  // fa-fan (512x512)
  fan: {
    viewBox: '0 0 512 512',
    path: 'M258.6 0c-1.7 0-3.4 .1-5.1 .5C168 17 115.6 102.3 130.5 189.3c2.9 17 8.4 32.9 15.9 47.4L32 224H29.4C13.2 224 0 237.2 0 253.4c0 1.7 .1 3.4 .5 5.1C17 344 102.3 396.4 189.3 381.5c17-2.9 32.9-8.4 47.4-15.9L224 480v2.6c0 16.2 13.2 29.4 29.4 29.4c1.7 0 3.4-.1 5.1-.5C344 495 396.4 409.7 381.5 322.7c-2.9-17-8.4-32.9-15.9-47.4L480 288h2.6c16.2 0 29.4-13.2 29.4-29.4c0-1.7-.1-3.4-.5-5.1C495 168 409.7 115.6 322.7 130.5c-17 2.9-32.9 8.4-47.4 15.9L288 32V29.4C288 13.2 274.8 0 258.6 0zM256 224a32 32 0 1 1 0 64 32 32 0 1 1 0-64z'
  },
  // fa-video (576x512)
  camera: FA_DEVICE_ICONS.camera,
  // fa-wifi (640x512)
  wifi: FA_DEVICE_ICONS.ap,
  // fa-flag (448x512)
  crit: {
    viewBox: '0 0 448 512',
    path: 'M64 32C64 14.3 49.7 0 32 0S0 14.3 0 32V64 368 480c0 17.7 14.3 32 32 32s32-14.3 32-32V352l64.3-16.1c41.1-10.3 84.6-5.5 122.5 13.4c44.2 22.1 95.5 24.8 141.7 7.4l34.7-13c12.5-4.7 20.8-16.6 20.8-30V66.1c0-23-24.2-38-44.8-27.7l-9.6 4.8c-46.3 23.2-100.8 23.2-147.1 0c-35.1-17.6-75.4-22-113.5-12.5L64 48V32z'
  },
  // fa-triangle-exclamation (512x512)
  warn: {
    viewBox: '0 0 512 512',
    path: 'M256 32c14.2 0 27.3 7.5 34.5 19.8l216 368c7.3 12.4 7.3 27.7 .2 40.1S486.3 480 472 480H40c-14.3 0-27.6-7.7-34.7-20.1s-7-27.8 .2-40.1l216-368C228.7 39.5 241.8 32 256 32zm0 128c-13.3 0-24 10.7-24 24V296c0 13.3 10.7 24 24 24s24-10.7 24-24V184c0-13.3-10.7-24-24-24zm32 224a32 32 0 1 0 -64 0 32 32 0 1 0 64 0z'
  },
  // fa-fire (448x512)
  heat: {
    viewBox: '0 0 448 512',
    path: 'M159.3 5.4c7.8-7.3 19.9-7.2 27.7 .1c27.6 25.9 53.5 53.8 77.7 84c11-14.4 23.5-30.1 37-42.9c7.9-7.4 20.1-7.4 28 .1c34.6 33 63.9 76.6 84.5 118c20.3 40.8 33.8 82.5 33.8 111.9C448 404.2 348.2 512 224 512C98.4 512 0 404.1 0 276.5c0-38.4 17.8-85.3 45.4-131.7C73.3 97.7 112.7 48.6 159.3 5.4zM225.7 416c25.3 0 47.7-7 68.8-21c42.1-29.4 53.4-88.2 28.1-134.4c-4.5-9-16-9.6-22.5-2l-25.2 29.3c-6.6 7.6-18.5 7.4-24.7-.5c-16.5-21-46-58.5-62.8-79.8c-6.3-8-18.3-8.1-24.7-.1c-33.8 42.5-50.8 69.3-50.8 99.4C112 375.4 162.6 416 225.7 416z'
  },
  // fa-hourglass-half (384x512)
  stale: {
    viewBox: '0 0 384 512',
    path: 'M32 0C14.3 0 0 14.3 0 32S14.3 64 32 64V75c0 42.4 16.9 83.1 46.9 113.1L146.7 256 78.9 323.9C48.9 353.9 32 394.6 32 437v11c-17.7 0-32 14.3-32 32s14.3 32 32 32H64 320h32c17.7 0 32-14.3 32-32s-14.3-32-32-32V437c0-42.4-16.9-83.1-46.9-113.1L237.3 256l67.9-67.9c30-30 46.9-70.7 46.9-113.1V64c17.7 0 32-14.3 32-32S369.7 0 352 0H320 64 32zM96 75V64H288V75c0 19-5.6 37.4-16 53H112c-10.3-15.6-16-34-16-53zm16 309c3.5-5.3 7.6-10.3 12.1-14.9L192 301.3l67.9 67.9c4.6 4.6 8.6 9.6 12.1 14.9H112z'
  },
  // fa-thumbtack (384x512)
  pin: {
    viewBox: '0 0 384 512',
    path: 'M32 32C32 14.3 46.3 0 64 0H320c17.7 0 32 14.3 32 32s-14.3 32-32 32H290.5l11.4 148.2c36.7 19.9 65.7 53.2 79.5 94.7l1 3c3.3 9.8 1.6 20.5-4.4 28.8s-15.7 13.3-26 13.3H32c-10.3 0-19.9-4.9-26-13.3s-7.7-19.1-4.4-28.8l1-3c13.8-41.5 42.8-74.8 79.5-94.7L93.5 64H64C46.3 64 32 49.7 32 32zM160 384h64v96c0 17.7-14.3 32-32 32s-32-14.3-32-32V384z'
  },
  // fa-ban (512x512)
  disabled: {
    viewBox: '0 0 512 512',
    path: 'M367.2 412.5L99.5 144.8C77.1 176.1 64 214.5 64 256c0 106 86 192 192 192c41.5 0 79.9-13.1 111.2-35.5zm45.3-45.3C434.9 335.9 448 297.5 448 256c0-106-86-192-192-192c-41.5 0-79.9 13.1-111.2 35.5L412.5 367.2zM0 256a256 256 0 1 1 512 0A256 256 0 1 1 0 256z'
  }
};

export const FA_UI_ICONS = {
  // fa-caret-right (256x512)
  caretRight: {
    viewBox: '0 0 256 512',
    path: 'M246.6 278.6c12.5-12.5 12.5-32.8 0-45.3l-128-128c-9.2-9.2-22.9-11.9-34.9-6.9s-19.8 16.6-19.8 29.6l0 256c0 12.9 7.8 24.6 19.8 29.6s25.7 2.2 34.9-6.9l128-128z'
  },
  // fa-caret-down (320x512)
  caretDown: {
    viewBox: '0 0 320 512',
    path: 'M137.4 374.6c12.5 12.5 32.8 12.5 45.3 0l128-128c9.2-9.2 11.9-22.9 6.9-34.9s-16.6-19.8-29.6-19.8L32 192c-12.9 0-24.6 7.8-29.6 19.8s-2.2 25.7 6.9 34.9l128 128z'
  },
  // fa-xmark (384x512)
  xmark: {
    viewBox: '0 0 384 512',
    path: 'M342.6 150.6c12.5-12.5 12.5-32.8 0-45.3s-32.8-12.5-45.3 0L192 210.7 86.6 105.4c-12.5-12.5-32.8-12.5-45.3 0s-12.5 32.8 0 45.3L146.7 256 41.4 361.4c-12.5 12.5-12.5 32.8 0 45.3s32.8 12.5 45.3 0L192 301.3 297.4 406.6c12.5 12.5 32.8 12.5 45.3 0s12.5-32.8 0-45.3L237.3 256 342.6 150.6z'
  },
  // fa-rotate-right (512x512)
  refresh: {
    viewBox: '0 0 512 512',
    path: 'M463.5 224H472c13.3 0 24-10.7 24-24V72c0-9.7-5.8-18.5-14.8-22.2s-19.3-1.7-26.2 5.2L413.4 96.6c-87.6-86.5-228.7-86.2-315.8 1c-87.5 87.5-87.5 229.3 0 316.8s229.3 87.5 316.8 0c12.5-12.5 12.5-32.8 0-45.3s-32.8-12.5-45.3 0c-62.5 62.5-163.8 62.5-226.3 0s-62.5-163.8 0-226.3c62.2-62.2 162.7-62.5 225.3-1L327 183c-6.9 6.9-8.9 17.2-5.2 26.2s12.5 14.8 22.2 14.8H463.5z'
  },
  // fa-crosshairs (512x512)
  crosshairs: {
    viewBox: '0 0 512 512',
    path: 'M256 0c17.7 0 32 14.3 32 32V66.7C368.4 80.1 431.9 143.6 445.3 224H480c17.7 0 32 14.3 32 32s-14.3 32-32 32H445.3C431.9 368.4 368.4 431.9 288 445.3V480c0 17.7-14.3 32-32 32s-32-14.3-32-32V445.3C143.6 431.9 80.1 368.4 66.7 288H32c-17.7 0-32-14.3-32-32s14.3-32 32-32H66.7C80.1 143.6 143.6 80.1 224 66.7V32c0-17.7 14.3-32 32-32zM128 256a128 128 0 1 0 256 0 128 128 0 1 0 -256 0zm128-80a80 80 0 1 1 0 160 80 80 0 1 1 0-160z'
  },
  // fa-magnifying-glass (512x512)
  search: {
    viewBox: '0 0 512 512',
    path: 'M416 208c0 45.9-14.9 88.3-40 122.7L502.6 457.4c12.5 12.5 12.5 32.8 0 45.3s-32.8 12.5-45.3 0L330.7 376c-34.4 25.2-76.8 40-122.7 40C93.1 416 0 322.9 0 208S93.1 0 208 0S416 93.1 416 208zM208 352a144 144 0 1 0 0-288 144 144 0 1 0 0 288z'
  },
  // fa-chevron-left (320x512)
  chevronLeft: {
    viewBox: '0 0 320 512',
    path: 'M9.4 233.4c-12.5 12.5-12.5 32.8 0 45.3l192 192c12.5 12.5 32.8 12.5 45.3 0s12.5-32.8 0-45.3L77.3 256 246.6 86.6c12.5-12.5 12.5-32.8 0-45.3s-32.8-12.5-45.3 0l-192 192z'
  },
  // fa-chevron-right (320x512)
  chevronRight: {
    viewBox: '0 0 320 512',
    path: 'M310.6 233.4c12.5 12.5 12.5 32.8 0 45.3l-192 192c-12.5 12.5-32.8 12.5-45.3 0s-12.5-32.8 0-45.3L242.7 256 73.4 86.6c-12.5-12.5-12.5-32.8 0-45.3s32.8-12.5 45.3 0l192 192z'
  }
} as const satisfies Readonly<
  Record<
    | 'caretRight'
    | 'caretDown'
    | 'xmark'
    | 'refresh'
    | 'crosshairs'
    | 'search'
    | 'chevronLeft'
    | 'chevronRight',
    FaIconDef
  >
>;

export interface FaIconOpts {
  readonly size: number;
  readonly fill?: string;
  readonly className?: string;
  readonly x?: number;
  readonly y?: number;
  readonly ariaHidden?: boolean;
}

const ICON_STRIPE_W = 32;
const CAM_ICON_STRIPE_W = 24;

export function iconStripeWidth(node: TopologyNode): number {
  return node.type === 'camera' ? CAM_ICON_STRIPE_W : ICON_STRIPE_W;
}

export function createFaIconSvg(def: FaIconDef, opts: FaIconOpts): SVGSVGElement {
  const attrs: Record<SvgAttrKey, string | number> = {
    viewBox: def.viewBox,
    width: opts.size,
    height: opts.size,
    fill: opts.fill ?? 'currentColor',
    'aria-hidden': opts.ariaHidden === false ? 'false' : 'true'
  };
  if (opts.className) attrs.class = opts.className;
  if (opts.x !== undefined) attrs.x = opts.x;
  if (opts.y !== undefined) attrs.y = opts.y;
  const svg = svgEl('svg', attrs);
  svg.appendChild(svgEl('path', { d: def.path }));
  return svg;
}

const LIGHT_STRIPE_HEX = ['#38bdf8', '#f59e0b', '#06b6d4', '#0ea5e9'] as const;
const LIGHT_STRIPE_COLORS: ReadonlySet<string> = new Set<string>(LIGHT_STRIPE_HEX);

/** WCAG 2.2 AA (>= 3:1) foreground glyph color for solid left-stripe backgrounds. */
export function stripeGlyphColor(hexBg: string): '#18181b' | '#ffffff' {
  return LIGHT_STRIPE_COLORS.has(hexBg.trim().toLowerCase()) ? '#18181b' : '#ffffff';
}

const PRINTER_VENDORS = [
  'epson',
  'brother',
  'lexmark',
  'kyocera',
  'zebra',
  'canon',
  'ricoh',
  'xerox',
  'konica'
] as const;
const VM_VENDORS = ['vmware', 'proxmox', 'qemu', 'kvm', 'xen', 'hyper-v'] as const;
const NAS_VENDORS = [
  'qnap',
  'synology',
  'asustor',
  'buffalo',
  'drobo',
  'wd my cloud',
  'western digital'
] as const;
const SERVER_VENDORS = ['supermicro', 'hewlett packard enterprise', 'hpe'] as const;
const IOT_VENDORS = ['espressif', 'tuya', 'sonoff', 'shelly', 'tasmota', 'aqara'] as const;
const UPS_VENDORS = ['apc', 'american power conversion', 'eaton', 'cyberpower'] as const;
const AP_VENDORS = [
  'tp-link',
  'tplink',
  'ubiquiti',
  'unifi',
  'aruba',
  'meraki',
  'ruckus',
  'mercusys',
  'tenda',
  'cambium'
] as const;

const PRINTER_TEXT = ['imp-', 'print', 'laserjet', 'mfp'] as const;
const VM_TEXT = ['vm-', 'esxi', 'proxmox', 'docker'] as const;
const NAS_TEXT = ['nas', 'truenas', 'qnap', 'synology', 'diskstation', 'ts-x53'] as const;
const SERVER_TEXT = ['srv', 'server', 'linux', 'ubuntu', 'debian', 'poweredge'] as const;
const LAPTOP_TEXT = ['nb-', 'note', 'laptop', 'macbook', 'thinkpad'] as const;
const TABLET_TEXT = ['ipad', 'tablet', 'tab-', 'galaxy-tab', 'kindle'] as const;
const TV_TEXT = [
  'android-tv',
  'smart-tv',
  'tv-',
  'chromecast',
  'firetv',
  'roku',
  'shield'
] as const;
const AC_TEXT = ['aire', 'ac-', 'clima', 'split', 'midea', 'gree', 'bgh', 'daikin'] as const;
const LIGHT_TEXT = ['luz', 'lamp', 'yeelight', 'hue', 'bulb', 'foco', 'led-'] as const;
const PLUG_TEXT = ['enchufe', 'plug', 'shelly', 'sonoff', 'relay', 'rele', 'switch-iot'] as const;
const SPEAKER_TEXT = ['echo', 'alexa', 'google-home', 'homepod', 'sonos', 'nest-mini'] as const;
const GAMEPAD_TEXT = ['ps4', 'ps5', 'xbox', 'nintendo', 'steamdeck', 'consola'] as const;
const IOT_TEXT = ['esp32', 'esp8266', 'tuya', 'tasmota', 'sensor', 'zigbee', 'iot'] as const;
const UPS_TEXT = ['ups', 'sai-', 'battery'] as const;
const AP_TEXT = ['wifi-', 'ap-', 'unifi', 'deco', 'omada', 'mesh'] as const;
const PHONE_TEXT = [
  'iphone',
  'android',
  'galaxy',
  'pixel',
  'xiaomi',
  'redmi',
  'motorola',
  'oneplus'
] as const;

function includesAny(haystack: string, needles: readonly string[]): boolean {
  return needles.some((token) => haystack.includes(token));
}

function matchKindFromText(text: string): DeviceKind | null {
  if (!text) return null;
  if (includesAny(text, PRINTER_TEXT)) return 'printer';
  if (includesAny(text, VM_TEXT)) return 'vm';
  if (includesAny(text, UPS_TEXT)) return 'ups';
  if (includesAny(text, AC_TEXT)) return 'ac';
  if (includesAny(text, LIGHT_TEXT)) return 'light';
  if (includesAny(text, PLUG_TEXT)) return 'plug';
  if (includesAny(text, SPEAKER_TEXT)) return 'speaker';
  if (includesAny(text, GAMEPAD_TEXT)) return 'gamepad';
  if (includesAny(text, TV_TEXT)) return 'tv';
  if (includesAny(text, TABLET_TEXT)) return 'tablet';
  if (includesAny(text, IOT_TEXT)) return 'iot';
  if (includesAny(text, AP_TEXT)) return 'ap';
  if (includesAny(text, NAS_TEXT)) return 'nas';
  if (includesAny(text, SERVER_TEXT)) return 'server';
  if (includesAny(text, LAPTOP_TEXT)) return 'laptop';
  if (includesAny(text, PHONE_TEXT)) return 'phone';
  return null;
}

const PROTOCOL_TYPE_KIND: Partial<Record<TopologyNode['type'], DeviceKind>> = {
  router: 'router',
  switch: 'switch',
  nvr: 'nvr',
  camera: 'camera',
  ap: 'ap',
  wan: 'wan',
  hub: 'hub'
};

export function resolveDeviceKind(node: TopologyNode): DeviceKind {
  if (node.icon_kind && isDeviceKind(node.icon_kind)) {
    return node.icon_kind;
  }
  const byType = PROTOCOL_TYPE_KIND[node.type];
  if (byType) return byType;

  const vendor = (node.vendor ?? '').toLowerCase();
  if (vendor) {
    if (includesAny(vendor, PRINTER_VENDORS)) return 'printer';
    if (includesAny(vendor, VM_VENDORS)) return 'vm';
    if (includesAny(vendor, NAS_VENDORS)) return 'nas';
    if (includesAny(vendor, SERVER_VENDORS)) return 'server';
    if (includesAny(vendor, UPS_VENDORS)) return 'ups';
    if (includesAny(vendor, IOT_VENDORS)) return 'iot';
    if (includesAny(vendor, AP_VENDORS)) return 'ap';
  }

  const byName = matchKindFromText((node.name ?? '').toLowerCase());
  if (byName) return byName;
  const sysDescr =
    'sys_descr' in node && typeof node.sys_descr === 'string' ? node.sys_descr.toLowerCase() : '';
  const byDescr = matchKindFromText(sysDescr);
  if (byDescr) return byDescr;

  if (node.type === 'wifi_client') return 'phone';
  if (node.type === 'host') return 'pc';
  return 'generic';
}
