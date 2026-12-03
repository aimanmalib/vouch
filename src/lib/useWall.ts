'use client';
import { useEffect, useState } from 'react';
import type { WallResponse } from './wall';
import type { BchNetwork } from './network';

export interface WallLoad {
  data: WallResponse | null;
  error: string | null;
  /** Set when `network` had nothing listed and chipnet is shown instead. */
  fellBackFrom: BchNetwork | null;
}

async function fetchWall(network: BchNetwork): Promise<WallResponse> {
  const res = await fetch(`/api/wall?network=${network}`);
  const json = (await res.json()) as WallResponse & { error?: string };
  if (!res.ok) throw new Error(json.error ?? `HTTP ${res.status}`);
  return json;
}

/** Staker addresses for the wall's identity badges (pledge id → address). Empty when they can't be read: no badges then. */
async function fetchWallIdentities(network: BchNetwork): Promise<Map<string, string>> {
  try {
    const res = await fetch(`/api/wall?network=${network}&identities=1`);
    const json = (await res.json()) as { identities?: unknown };
    if (!res.ok || !json.identities || typeof json.identities !== 'object') return new Map();
    return new Map(Object.entries(json.identities).filter((e): e is [string, string] => typeof e[1] === 'string'));
  } catch {
    return new Map();
  }
}

/** The wall for a network; an empty mainnet wall falls back to chipnet (never an empty wall). */
export function useWall(network: BchNetwork, attempt = 0): WallLoad {
  const [state, setState] = useState<WallLoad & { key: string }>({ key: '', data: null, error: null, fellBackFrom: null });
  const key = `${network}:${attempt}`;
  useEffect(() => {
    let live = true;
    (async () => {
      try {
        let data = await fetchWall(network);
        let fellBackFrom: BchNetwork | null = null;
        if (data.cards.length === 0 && network !== 'chipnet') {
          data = await fetchWall('chipnet');
          fellBackFrom = network;
        }
        if (live) setState({ key, data, error: null, fellBackFrom });
      } catch (e) {
        if (live) setState({ key, data: null, error: (e as Error).message, fellBackFrom: null });
      }
    })();
    return () => {
      live = false;
    };
  }, [network, key]);
  return state.key === key ? state : { data: null, error: null, fellBackFrom: null };
}

/**
 * Staker addresses for the wall's identity badges (pledge id → full address), read once for each load of `wall` and only
 * when one of its cards has badges on. Null while loading; empty when the read fails, and then no badges show. Each load
 * reads them again, so coming back to a network never reuses addresses read before a staker turned badges off.
 */
export function useWallIdentities(wall: WallResponse | null): Map<string, string> | null {
  const wanted = wall && wall.cards.some((c) => c.showIdentity) ? wall : null;
  const [state, setState] = useState<{ wall: WallResponse; map: Map<string, string> } | null>(null);
  useEffect(() => {
    if (!wanted) return;
    let live = true;
    void fetchWallIdentities(wanted.network).then((map) => {
      if (live) setState({ wall: wanted, map });
    });
    return () => {
      live = false;
    };
  }, [wanted]);
  return wanted && state?.wall === wanted ? state.map : null;
}
