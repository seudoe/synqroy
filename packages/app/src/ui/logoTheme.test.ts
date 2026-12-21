import { describe, expect, it } from 'vitest';
import { themedLogo } from './logoTheme.js';

const url = (svg: string): string =>
  `data:image/svg+xml;base64,${btoa(String.fromCharCode(...new TextEncoder().encode(svg)))}`;
const text = (dataUrl: string): string =>
  new TextDecoder().decode(
    Uint8Array.from(atob(dataUrl.slice(dataUrl.indexOf(',') + 1)), (c) => c.charCodeAt(0)),
  );

const SVG =
  '<svg xmlns="http://www.w3.org/2000/svg"><style>path{fill:#2f6fd1}' +
  '@media (prefers-color-scheme: dark){path{fill:#8db8ff}}</style><path d="M0 0h1v1z"/></svg>';

describe('an extension logo that has a dark rule', () => {
  it('has the dark rule switched on when the app is dark, wherever the system is', () => {
    expect(text(themedLogo(url(SVG), true))).toContain('@media all{path{fill:#8db8ff}}');
  });

  it('has it switched off when the app is light', () => {
    expect(text(themedLogo(url(SVG), false))).toContain('@media not all{path{fill:#8db8ff}}');
  });

  it('turns a light rule the other way round', () => {
    const light = SVG.replace('dark', 'light');
    expect(text(themedLogo(url(light), true))).toContain('@media not all');
    expect(text(themedLogo(url(light), false))).toContain('@media all');
  });

  it('leaves a logo without such rules, and any picture, as it is', () => {
    const plain = url('<svg xmlns="http://www.w3.org/2000/svg"><path d="M0 0h1v1z"/></svg>');
    expect(themedLogo(plain, true)).toBe(plain);
    expect(themedLogo('data:image/png;base64,AAAA', true)).toBe('data:image/png;base64,AAAA');
  });
});
