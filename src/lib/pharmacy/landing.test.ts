import { describe, expect, it } from 'vitest';

import { pharmacyLandingPath } from './landing';

const report = 'reports:operational';
const dispense = 'pharmacy:dispense';
const counter = 'pharmacy:counter';
const dispensing = 'pharmacy-dispensing';
const counterModule = 'pharmacy-counter';

describe('pharmacyLandingPath', () => {
  it.each([
    {
      name: 'reports take precedence',
      grants: [counter, dispense, report],
      modules: [dispensing, counterModule],
      path: '/dashboard',
    },
    {
      name: 'reports do not require a paid module',
      grants: [report],
      modules: [],
      path: '/dashboard',
    },
    {
      name: 'licensed pharmacist',
      grants: [dispense],
      modules: [dispensing],
      path: '/pharmacy/pharmacist-queue',
    },
    {
      name: 'licensed cashier',
      grants: [counter],
      modules: [counterModule],
      path: '/pharmacy/counter',
    },
    {
      name: 'dispensing takes precedence over counter',
      grants: [counter, dispense],
      modules: [counterModule, dispensing],
      path: '/pharmacy/pharmacist-queue',
    },
    {
      name: 'unlicensed dispensing falls through to licensed counter',
      grants: [dispense, counter],
      modules: [counterModule],
      path: '/pharmacy/counter',
    },
    {
      name: 'counter license cannot grant queue access',
      grants: [dispense],
      modules: [counterModule],
      path: '/dashboard',
    },
    {
      name: 'dispensing license cannot grant counter access',
      grants: [counter],
      modules: [dispensing],
      path: '/dashboard',
    },
    {
      name: 'licenses alone never grant access',
      grants: [],
      modules: [dispensing, counterModule],
      path: '/dashboard',
    },
    {
      name: 'unrelated and empty grants do not match',
      grants: ['', 'pharmacy:inventory'],
      modules: [dispensing, counterModule],
      path: '/dashboard',
    },
    {
      name: 'unrelated modules cannot grant access',
      grants: [dispense, counter],
      modules: ['', 'pharmacy-core', 'restaurant-sop'],
      path: '/dashboard',
    },
    { name: 'empty lists fall back to staff home', grants: [], modules: [], path: '/dashboard' },
  ])('handles $name', ({ grants, modules, path }) => {
    expect(pharmacyLandingPath(grants, modules)).toBe(path);
  });

  it.each([[], null, undefined])(
    'fails closed for missing or empty entitlements (%j)',
    (modules) => {
      expect(pharmacyLandingPath([dispense, counter], modules)).toBe('/dashboard');
    }
  );
});
