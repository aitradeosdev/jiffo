import { RateLimit } from '../common/rate-limit';
import { Controller, Get, Inject, Logger, Param, Query, UseGuards } from '@nestjs/common';
import { z } from 'zod';
import { AuthGuard, CurrentAuth } from '../auth/auth.guard';
import type { AuthContext } from '../auth/auth.types';
import { ZodBody } from '../common/zod-body';
import { notFound } from '../common/errors';
import { MAPS, type MapsAdapter } from '../adapters/maps';
import { ServiceAreasService } from '../countries/service-areas';
import { STOP_ADDRESS_MAX, STOP_ADDRESS_MIN, STOP_LABEL_MAX } from '../errands/errand-input';

const SearchQuery = z.object({
  q: z.string().trim().min(2).max(120),
  lat: z.coerce.number().min(-90).max(90).optional(),
  lng: z.coerce.number().min(-180).max(180).optional(),
  /** One per search session, so the provider bills a search and its pick as one. */
  session: z.string().max(64).optional(),
});
const DetailQuery = z.object({ session: z.string().max(64).optional() });

/** A coordinate in plain decimals: never empty (which a number would read as 0), hex, an exponent or Infinity. */
const Degrees = (limit: number) =>
  z
    .string()
    .regex(/^-?\d{1,3}(\.\d{1,15})?$/)
    .transform(Number)
    .pipe(z.number().min(-limit).max(limit));
const SpotQuery = z.object({ lat: Degrees(90), lng: Degrees(180) });

/** What a spot with no address the provider could give is called. */
const UNNAMED_SPOT = 'Spot on the map';

/** Address search for the apps. Signed-in only, so the provider key can't be used by anyone else. */
@Controller('places')
@RateLimit('paid')
@UseGuards(AuthGuard)
export class PlacesController {
  private readonly logger = new Logger('Places');

  constructor(
    @Inject(MAPS) private readonly maps: MapsAdapter,
    private readonly serviceAreas: ServiceAreasService,
  ) {}

  @Get('autocomplete')
  autocomplete(@CurrentAuth() auth: AuthContext, @Query(new ZodBody(SearchQuery)) q: z.infer<typeof SearchQuery>) {
    const near = q.lat !== undefined && q.lng !== undefined ? { lat: q.lat, lng: q.lng } : undefined;
    return this.maps.autocomplete({ query: q.q, near, countryCode: auth.countryCode, sessionToken: q.session });
  }

  /**
   * A spot chosen on the map: the spot itself, to 6 decimals (about 10 cm), called by the provider's nearest address,
   * with the state and area it is in where Jiffo works there. The spot is what counts, so one with no address there,
   * or a provider that fails, still gives a spot to choose, called by its coordinates. Before `:placeId`, which
   * would take "reverse" as an id.
   */
  @Get('reverse')
  async reverse(@CurrentAuth() auth: AuthContext, @Query(new ZodBody(SpotQuery)) q: z.infer<typeof SpotQuery>) {
    const spot = { lat: Number(q.lat.toFixed(6)), lng: Number(q.lng.toFixed(6)) };
    const [found, [at]] = await Promise.all([
      this.maps.reverse(spot).catch((error: unknown) => {
        const why = error instanceof Error ? error.message : String(error);
        this.logger.warn(`No address for a spot on the map (${this.maps.name}): ${why}`);
        return null;
      }),
      this.serviceAreas.servedAt(auth.countryCode, [spot]),
    ]);
    const name = found?.name.trim().slice(0, STOP_LABEL_MAX).trim();
    const address = found?.address.trim().slice(0, STOP_ADDRESS_MAX).trim() ?? '';
    return {
      placeId: `pin:${spot.lat},${spot.lng}`,
      name: name || UNNAMED_SPOT,
      address: address.length >= STOP_ADDRESS_MIN ? address : `${spot.lat.toFixed(5)}, ${spot.lng.toFixed(5)}`,
      lat: spot.lat,
      lng: spot.lng,
      stateCode: at?.stateCode ?? null,
      areaId: at?.areaId ?? null,
    };
  }

  /**
   * The place, with the state and area it is in where Jiffo works there (both null otherwise): from Jiffo's own
   * map of areas, never the provider's name for the region.
   */
  @Get(':placeId')
  async place(
    @CurrentAuth() auth: AuthContext,
    @Param('placeId') placeId: string,
    @Query(new ZodBody(DetailQuery)) q: z.infer<typeof DetailQuery>,
  ) {
    // Google's ids and Mapbox's base64 ones; the adapters encode them again for the provider's address.
    if (!/^[\w\-+/=.]{1,300}$/.test(placeId)) throw notFound('place_not_found', 'Place not found');
    const place = await this.maps.place(placeId, q.session);
    if (!place) throw notFound('place_not_found', 'Place not found');
    const { region: _, ...rest } = place;
    const [at] = await this.serviceAreas.servedAt(auth.countryCode, [place]);
    return { ...rest, stateCode: at?.stateCode ?? null, areaId: at?.areaId ?? null };
  }
}
