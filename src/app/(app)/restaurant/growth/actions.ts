'use server';

import { TRPCError } from '@trpc/server';
import { createTRPCContext } from '@/server/trpc';
import { appRouter } from '@/server/routers/_app';
import {
  growthReadInput,
  growthReviewInput,
  type GrowthGenerationResult,
  type GrowthView,
} from '@/lib/restaurant/growth-review-contract';

export async function loadGrowthReview(raw: unknown): Promise<GrowthView> {
  const input = growthReadInput.safeParse(raw);
  if (!input.success) return { status: 'INVALID' };
  try {
    return await appRouter
      .createCaller(await createTRPCContext())
      .restaurantGrowth.read(input.data);
  } catch (error) {
    return {
      status:
        error instanceof TRPCError && ['FORBIDDEN', 'UNAUTHORIZED'].includes(error.code)
          ? 'DENIED'
          : 'UNAVAILABLE',
    };
  }
}
export async function submitGrowthReview(raw: unknown): Promise<GrowthView> {
  const input = growthReviewInput.parse(raw);
  return appRouter.createCaller(await createTRPCContext()).restaurantGrowth.review(input);
}

export async function listGrowth(raw: unknown) {
  const { growthListInput } = await import('@/lib/restaurant/growth-generation');
  try {
    return await appRouter
      .createCaller(await createTRPCContext())
      .restaurantGrowth.list(growthListInput.parse(raw));
  } catch {
    return { status: 'UNAVAILABLE' as const };
  }
}
export async function generateGrowth(raw: unknown): Promise<GrowthGenerationResult> {
  const { growthGenerateInput } = await import('@/lib/restaurant/growth-generation');
  const input = growthGenerateInput.safeParse(raw);
  if (!input.success) return { error: 'INVALID' };
  try {
    return await appRouter
      .createCaller(await createTRPCContext())
      .restaurantGrowth.generate(input.data);
  } catch (error) {
    if (error instanceof TRPCError) {
      if (error.code === 'FORBIDDEN' || error.code === 'UNAUTHORIZED') return { error: 'DENIED' };
      if (error.code === 'CONFLICT') return { error: 'CONFLICT' };
      if (error.code === 'BAD_REQUEST') return { error: 'INVALID' };
    }
    // A transport or database failure can leave the original write outcome unknown.
    throw error;
  }
}
