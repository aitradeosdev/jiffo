import request from 'supertest';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { MAPS, type MapsAdapter } from '../src/adapters/maps';
import { createTestApp, signIn, type Person, type TestApp } from './helpers';

/**
 * A spot chosen on the map, for a pickup, an extra stop or a drop-off: the app asks what is there once the map stops
 * moving. The spot itself is what counts; the address the maps provider has nearest it only names it.
 */
describe('the address at a spot chosen on the map', () => {
  let t: TestApp;
  let customer: Person;

  beforeAll(async () => {
    t = await createTestApp();
    customer = await signIn(t, 'customer');
  });
  afterEach(() => vi.restoreAllMocks());
  afterAll(() => t.close());

  const at = (query: string, who: Person | null = customer) => {
    const asking = request(t.http).get(`/v1/places/reverse${query}`);
    return who ? asking.set(who.headers) : asking;
  };
  const maps = () => t.app.get<MapsAdapter>(MAPS);

  it('names the spot from the maps provider, keeps the spot itself, and says whether Jiffo works there', async () => {
    // A few metres from 12 Admiralty Way, which the development stand-in knows.
    const found = await at('?lat=6.44915&lng=3.47055').expect(200);
    expect(found.body).toEqual({
      placeId: 'pin:6.44915,3.47055',
      name: '12 Admiralty Way',
      address: 'Lekki Phase 1, Lagos',
      lat: 6.44915,
      lng: 3.47055,
      stateCode: 'LA',
      areaId: expect.any(String),
    });
  });

  it('asks about the spot to six decimals, about 10 cm', async () => {
    const asked = vi.spyOn(maps(), 'reverse');
    const found = await at('?lat=6.4491512345&lng=3.4705512345').expect(200);
    expect(asked).toHaveBeenCalledWith({ lat: 6.449151, lng: 3.470551 });
    expect(found.body).toMatchObject({ placeId: 'pin:6.449151,3.470551', lat: 6.449151, lng: 3.470551 });
  });

  it('calls a spot with no address by its coordinates, and still says whether Jiffo works there', async () => {
    // Yaba: in Lagos, and far from the few places the stand-in knows.
    const yaba = await at('?lat=6.5095&lng=3.3711').expect(200);
    expect(yaba.body).toMatchObject({
      name: 'Spot on the map',
      address: '6.50950, 3.37110',
      stateCode: 'LA',
      areaId: expect.any(String),
    });
    // Abuja, where the test setup has no area.
    const abuja = await at('?lat=9.0765&lng=7.3986').expect(200);
    expect(abuja.body).toMatchObject({ name: 'Spot on the map', stateCode: null, areaId: null });
  });

  it('still lets the spot be chosen when the provider fails, as the spot is what counts', async () => {
    vi.spyOn(maps(), 'reverse').mockRejectedValue(new Error('Google answered REQUEST_DENIED: not authorized'));
    const res = await at('?lat=6.44915&lng=3.47055').expect(200);
    expect(res.body).toMatchObject({
      name: 'Spot on the map',
      address: '6.44915, 3.47055',
      stateCode: 'LA',
      areaId: expect.any(String),
    });
  });

  it('keeps a long name and address to what an errand stop takes', async () => {
    vi.spyOn(maps(), 'reverse').mockResolvedValue({ name: `  ${'N'.repeat(80)}`, address: 'A'.repeat(400) });
    const res = await at('?lat=6.44915&lng=3.47055').expect(200);
    expect(res.body.name).toBe('N'.repeat(60));
    expect(res.body.address).toBe('A'.repeat(300));
    vi.spyOn(maps(), 'reverse').mockResolvedValue({ name: ' ', address: '' });
    const blank = await at('?lat=6.44915&lng=3.47055').expect(200);
    expect(blank.body).toMatchObject({ name: 'Spot on the map', address: '6.44915, 3.47055' });
  });

  it('takes only a real point, and only from someone signed in', async () => {
    const asked = vi.spyOn(maps(), 'reverse');
    for (const query of [
      '',
      '?lat=6.4',
      '?lng=3.4',
      '?lat=&lng=',
      '?lat=91&lng=3.4',
      '?lat=6.4&lng=-181',
      '?lat=abc&lng=3.4',
      '?lat=Infinity&lng=3.4',
      '?lat=6.4&lng=0x10',
      '?lat=6.4&lng=1e1',
    ]) {
      await at(query).expect(400);
    }
    expect(asked).not.toHaveBeenCalled();
    await at('?lat=6.44915&lng=3.47055', null).expect(401);
  });
});
