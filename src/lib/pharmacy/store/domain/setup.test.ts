// @vitest-environment node
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { createDomainSetupPreview, type DomainScope } from './setup';

const north = {
  ownerOrganizationId: 'north',
  shop: {
    organizationId: 'north',
    shopKey: '68da3bb8-e6e4-474b-8d79-54e7c96ea50e',
    enabled: false,
  },
};
const south = {
  ownerOrganizationId: 'south',
  shop: {
    organizationId: 'south',
    shopKey: 'bb78f1ae-7801-4fb4-9651-1661fc712fae',
    enabled: false,
  },
};
const host = 'shop.north.test';
const otherHost = 'south.test';
const read = { action: 'read' };
const connect = { action: 'connect', host };
const denied = { status: 'UNAVAILABLE' };
const unavailable = { status: 'DISCONNECTED', error: 'DOMAIN_UNAVAILABLE' };

function fixture() {
  const hosts = new Map<string, 'available' | 'occupied'>([
    [host, 'available'],
    [otherHost, 'available'],
    ['workspace.test', 'occupied'],
  ]);
  const txt = new Map<string, string[][]>();
  const preview = createDomainSetupPreview({ hosts, txt });
  function claim(scope: DomainScope = north, domain = host) {
    const view = preview.manage(scope, { action: 'connect', host: domain });
    if (view.status !== 'TXT_PENDING') throw new Error('Expected a fresh challenge');
    const { claimId, record } = view;
    return {
      view,
      record,
      check: { action: 'check', claimId },
      disconnect: { action: 'disconnect', confirmed: true, claimId },
    };
  }
  return { ...preview, hosts, txt, claim };
}

beforeEach(() => {
  vi.stubEnv('PLATFORM_BASE_DOMAIN', 'hub.test');
  vi.stubEnv('SHARED_APP_HOSTS', 'shared.test');
  vi.stubEnv('NEXT_PUBLIC_APP_URL', 'https://app.test/');
  vi.stubEnv('AUTH_URL', 'https://auth.test');
  vi.stubEnv('VERCEL_URL', 'deployment.test');
});
afterEach(() => vi.unstubAllEnvs());

describe('pharmacy domain preview', () => {
  it.each([
    '',
    'test',
    '127.0.0.1',
    '[::1]',
    'shop.localhost',
    'shop.local',
    'shop.internal',
    'hub.test',
    'admin.hub.test',
    'store.hub.test',
    'nested.store.hub.test',
    'shared.test',
    'app.test',
    'auth.test',
    'deployment.test',
    'https://shop.north.test',
    'shop.north.test:443',
    'shop.north.test, other.test',
    'user@shop.north.test',
    'shop.north.test/',
    '*.north.test',
    'bad..test',
    '-bad.test',
    'bad-.test',
    'bad_name.test',
    'bad.test..',
    'é.test',
    'a'.repeat(64) + '.test',
    'a'.repeat(4096) + '.test',
    ('a'.repeat(60) + '.').repeat(4) + 'test',
  ])('refuses malformed or non-custom domain %j even if marked available', (input) => {
    const { manage, inspectHost, hosts } = fixture();
    hosts.set(input, 'available');
    expect(manage(north, { action: 'connect', host: input })).toEqual({
      status: 'DISCONNECTED',
      error: 'INVALID_HOST',
    });
    expect(inspectHost(north, input)).toBeNull();
    expect(manage(north, read)).toEqual({ status: 'DISCONNECTED' });
  });

  it('allows exactly enough room for the full TXT name on a pharmacy domain', () => {
    const { hosts, claim, manage } = fixture();
    const prefix = '_devfathom-verification.';
    const suffix = ('.' + 'b'.repeat(63)).repeat(3) + '.test';
    const longest = 'a'.repeat(253 - prefix.length - suffix.length) + suffix;
    hosts.set(longest, 'available');
    hosts.set('x' + longest, 'available');
    expect(claim(north, longest + '.').record.name).toHaveLength(253);
    expect(manage(south, { action: 'connect', host: 'x' + longest })).toEqual({
      status: 'DISCONNECTED',
      error: 'INVALID_HOST',
    });
  });

  it('refuses unknown and occupied names without disclosing who owns a domain', () => {
    const { manage, inspectHost } = fixture();
    for (const input of ['unknown.test', 'workspace.test']) {
      expect(manage(north, { action: 'connect', host: input })).toEqual(unavailable);
      expect(inspectHost(north, input)).toBeNull();
    }
  });

  it('allows one canonical host per disabled shop and one shop per host', () => {
    const { manage, claim } = fixture();
    const first = claim(north, 'SHOP.North.Test.');
    expect(first.view.host).toBe(host);
    expect(manage(south, connect)).toEqual(unavailable);
    expect(manage(south, { action: 'connect', host: 'Shop.North.Test.' })).toEqual(unavailable);
    expect(manage(north, connect)).toEqual(denied);
    expect(manage(north, { action: 'connect', host: otherHost })).toEqual(denied);
    expect(
      manage(
        { ...south, shop: { ...south.shop, shopKey: north.shop.shopKey } },
        { action: 'connect', host: otherHost }
      )
    ).toEqual(unavailable);
    expect(manage(north, read)).toEqual(first.view);
    expect(manage(south, read)).toEqual({ status: 'DISCONNECTED' });
  });

  it('does not trust a client to select a tenant, assert verification or activate a shop', () => {
    const { manage, claim, inspectHost } = fixture();
    const { check, disconnect, view } = claim();
    for (const input of [
      { ...read, organizationId: north.ownerOrganizationId },
      { ...read, shopKey: north.shop.shopKey },
      { ...check, verified: true },
      { ...check, txt: view.record.value },
      { ...disconnect, confirmed: false },
      { action: 'activate' },
      null,
    ]) {
      expect(manage(north, input)).toEqual(denied);
    }
    expect(manage(north, read)).toEqual(view);
    expect(inspectHost(north, host)).toBeNull();
  });

  it('matches only one complete TXT answer at the exact name and never infers HTTPS', () => {
    const { manage, claim, txt, inspectHost } = fixture();
    const { record, check, view } = claim();
    expect(record).toEqual({
      type: 'TXT',
      name: '_devfathom-verification.shop.north.test',
      value: expect.stringMatching(/^[a-zA-Z0-9_-]{32}$/),
    });
    const { name, value } = record;
    txt.set('_devfathom-verification.north.test', [[value]]);
    expect(manage(north, check)).toEqual(view);
    for (const answers of [
      [['other']],
      [[value + ' ']],
      [[value.slice(0, 4)], [value.slice(4)]],
      [[value], ['other']],
      [[value], [value]],
      [['x'.repeat(1000)]],
    ]) {
      txt.set(name, answers);
      expect(manage(north, check)).toEqual({ ...view, status: 'TXT_MISMATCH' });
      expect(inspectHost(north, host)).toBeNull();
    }
    txt.set(name, [[value.slice(0, 4), value.slice(4)]]);
    expect(inspectHost(north, host)).toBeNull();
    expect(manage(north, check)).toEqual({ status: 'HTTPS_PENDING', host, claimId: view.claimId });
    expect(inspectHost(north, 'SHOP.North.test.')).toEqual({
      host,
      status: 'HTTPS_PENDING',
      publicAccess: false,
    });
    for (const input of [
      otherHost,
      null,
      undefined,
      host + ':443',
      host + ', other.test',
      'www.' + host,
    ]) {
      expect(inspectHost(north, input)).toBeNull();
    }
    txt.delete(name);
    expect(inspectHost(north, host)).toBeNull();
    expect(manage(north, read)).toEqual(view);
    expect(north.shop.enabled).toBe(false);
  });

  it('requires fresh owner scope and the original shop identity for every operation', () => {
    const { manage, inspectHost, claim, txt } = fixture();
    const first = claim();
    const second = claim(south, otherHost);
    txt.set(first.record.name, [[first.record.value]]);
    expect(inspectHost(north, host)).toBeNull();
    expect(manage(north, first.check).status).toBe('HTTPS_PENDING');
    for (const scope of [
      null,
      { ...north, shop: null },
      { ...south, shop: north.shop },
      { ...north, shop: { ...north.shop, shopKey: south.shop.shopKey } },
      { ...north, shop: { ...north.shop, enabled: true } },
    ]) {
      for (const command of [read, connect, first.check, first.disconnect]) {
        expect(manage(scope, command)).toEqual(denied);
      }
      expect(inspectHost(scope, host)).toBeNull();
    }
    expect(inspectHost(south, host)).toBeNull();
    expect(manage(south, first.check)).toEqual(denied);
    expect(manage(south, first.disconnect)).toEqual(denied);
    expect(manage(south, read)).toEqual(second.view);
    expect(manage(north, read).status).toBe('HTTPS_PENDING');
  });

  it('drops a match if the host becomes reserved and still permits rollback', () => {
    const { manage, inspectHost, claim, hosts, txt } = fixture();
    const first = claim();
    const recovery = { status: 'UNAVAILABLE', claimId: first.view.claimId };
    txt.set(first.record.name, [[first.record.value]]);
    expect(manage(north, first.check).status).toBe('HTTPS_PENDING');
    hosts.delete(host);
    expect(inspectHost(north, host)).toBeNull();
    expect(manage(north, read)).toEqual(recovery);
    hosts.set(host, 'occupied');
    expect(manage(north, read)).toEqual(recovery);
    expect(manage(north, first.check)).toEqual(denied);
    hosts.set(host, 'available');
    vi.stubEnv('SHARED_APP_HOSTS', host);
    expect(inspectHost(north, host)).toBeNull();
    expect(manage(north, read)).toEqual(recovery);
    expect(manage(north, first.disconnect)).toEqual({ status: 'DISCONNECTED' });
    expect(manage(south, connect)).toEqual({ status: 'DISCONNECTED', error: 'INVALID_HOST' });
  });

  it('keeps recovery private and retains ownership until the original owner confirms', () => {
    const { manage, claim, hosts } = fixture();
    const first = claim();
    hosts.set(host, 'occupied');
    for (const scope of [
      null,
      { ...south, shop: north.shop },
      { ...north, shop: { ...north.shop, shopKey: south.shop.shopKey } },
      { ...north, shop: { ...north.shop, enabled: true } },
    ]) {
      expect(manage(scope, read)).toEqual(denied);
      expect(manage(scope, first.disconnect)).toEqual(denied);
    }
    expect(manage(south, read)).toEqual({ status: 'DISCONNECTED' });
    expect(manage(south, first.disconnect)).toEqual(denied);
    expect(manage(north, { ...first.disconnect, confirmed: false })).toEqual(denied);
    expect(manage(north, { action: 'connect', host: otherHost })).toEqual(denied);
    hosts.set(host, 'available');
    expect(manage(south, connect)).toEqual(unavailable);
    expect(manage(north, read)).toEqual(first.view);
  });

  it('disconnects immediately, rotates the challenge and rejects delayed checks and removal', () => {
    const { manage, inspectHost, claim, txt } = fixture();
    const first = claim();
    txt.set(first.record.name, [[first.record.value]]);
    expect(manage(north, first.check).status).toBe('HTTPS_PENDING');
    expect(manage(north, first.disconnect)).toEqual({ status: 'DISCONNECTED' });
    expect(inspectHost(north, host)).toBeNull();
    const next = claim();
    expect(next.record.value).not.toBe(first.record.value);
    expect(manage(north, first.check)).toEqual(denied);
    expect(manage(north, first.disconnect)).toEqual(denied);
    expect(manage(north, next.check).status).toBe('TXT_MISMATCH');
    expect(manage(north, next.disconnect)).toEqual({ status: 'DISCONNECTED' });
    const moved = claim(south);
    expect(manage(south, moved.check).status).toBe('TXT_MISMATCH');
    expect(inspectHost(south, host)).toBeNull();
    expect(txt.get(first.record.name)).toEqual([[first.record.value]]);
  });
});
