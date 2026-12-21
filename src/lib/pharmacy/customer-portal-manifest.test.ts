// @vitest-environment node
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

import { GET } from '@/app/(public)/my-pharmacy/manifest.webmanifest/route';
import { portalManifest } from './customer-portal-manifest';

describe('customer portal manifest', () => {
  it('installs the customer portal with a stable application ID and scoped launch', () => {
    const manifest = portalManifest();
    expect(manifest).toMatchObject({
      id: '/my-pharmacy',
      name: 'My pharmacy',
      short_name: 'My pharmacy',
      start_url: '/my-pharmacy',
      scope: '/my-pharmacy',
      display: 'standalone',
      orientation: 'portrait',
    });
    expect(manifest.description.trim()).not.toBe('');
    expect(manifest.theme_color).toMatch(/^#[0-9a-f]{6}$/i);
    expect(manifest.background_color).toBe(manifest.theme_color);
  });

  it('provides separate install icons at both sizes and a maskable 512px icon', () => {
    const { icons } = portalManifest();
    expect(icons.map(({ sizes, purpose }) => [sizes, purpose])).toEqual(
      expect.arrayContaining([
        ['192x192', 'any'],
        ['512x512', 'any'],
        ['512x512', 'maskable'],
      ])
    );
    expect(new Set(icons.map(({ src }) => src)).size).toBe(icons.length);
  });

  it.each(portalManifest().icons)('ships $src as a PNG at the advertised $sizes', (icon) => {
    expect(icon.src).toMatch(/^\/[\w/-]+\.png$/);
    expect(icon.type).toBe('image/png');
    const png = readFileSync(new URL(`../../../public${icon.src}`, import.meta.url));
    expect(png.subarray(0, 8).toString('hex')).toBe('89504e470d0a1a0a');
    expect(png.toString('ascii', 12, 16)).toBe('IHDR');
    expect(`${png.readUInt32BE(16)}x${png.readUInt32BE(20)}`).toBe(icon.sizes);
  });

  it('serves the manifest as public cacheable installer metadata', async () => {
    const response = GET();
    expect(response.status).toBe(200);
    expect(response.headers.get('Content-Type')).toBe('application/manifest+json');
    expect(response.headers.get('Cache-Control')).toBe('public, max-age=3600');
    await expect(response.json()).resolves.toEqual(portalManifest());
  });
});
