/**
 * useMediaQuery shares one MediaQueryList and one listener per query: re-renders never call
 * matchMedia, hundreds of subscribers add one listener, and nothing is left listening once
 * they unmount.
 */
import { act, render } from "@testing-library/react";
import { useState } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { listenedMediaQueries, useMediaQuery } from "./media.ts";
import { forEachSeed, pickInt, pickOne, simulationParams } from "./seeded.ts";

/** A matchMedia whose answers the test sets, counting calls and live listeners. */
function fakeMedia() {
  const state = new Map<string, boolean>();
  const listeners = new Map<string, Set<() => void>>();
  let calls = 0;
  const matchMedia = (query: string) => {
    calls++;
    return {
      media: query,
      get matches() {
        return state.get(query) ?? false;
      },
      addEventListener: (_type: string, l: () => void) => {
        let set = listeners.get(query);
        if (!set) listeners.set(query, (set = new Set()));
        set.add(l);
      },
      removeEventListener: (_type: string, l: () => void) => listeners.get(query)?.delete(l),
    } as unknown as MediaQueryList;
  };
  return {
    matchMedia,
    calls: () => calls,
    set(query: string, matches: boolean) {
      if ((state.get(query) ?? false) === matches) return;
      state.set(query, matches);
      for (const l of [...(listeners.get(query) ?? [])]) l();
    },
    listenerCount: () => [...listeners.values()].reduce((n, s) => n + s.size, 0),
    listenersFor: (query: string) => listeners.get(query)?.size ?? 0,
  };
}

let media: ReturnType<typeof fakeMedia>;
beforeEach(() => {
  media = fakeMedia();
  vi.stubGlobal("matchMedia", media.matchMedia);
});
afterEach(() => vi.unstubAllGlobals());

function Probe({ query, id, renders }: { query: string; id: number; renders?: { n: number } }) {
  const matches = useMediaQuery(query);
  if (renders) renders.n++;
  return <span data-probe={id} data-query={query}>{matches ? "yes" : "no"}</span>;
}

describe("useMediaQuery", () => {
  it("adds one listener for many subscribers and never calls matchMedia on a re-render", () => {
    let bump = () => {};
    function Many() {
      const [, setTick] = useState(0);
      bump = () => setTick((t) => t + 1);
      return <>{Array.from({ length: 512 }, (_, i) => <Probe key={i} id={i} query="(min-width: 900px)" />)}</>;
    }
    const view = render(<Many />);
    expect(media.listenerCount()).toBe(1);
    const after = media.calls();
    for (let i = 0; i < 20; i++) act(() => bump());
    expect(media.calls()).toBe(after);
    act(() => media.set("(min-width: 900px)", true));
    expect(view.container.querySelectorAll("span")[511]!.textContent).toBe("yes");
    view.unmount();
    expect(media.listenerCount()).toBe(0);
    expect(listenedMediaQueries()).toEqual([]);
  });

  it("random mounts, unmounts and query changes leak no listeners, and every subscriber sees changes", async () => {
    const QUERIES = ["(min-width: 900px)", "(min-width: 1240px)", "(prefers-reduced-motion: reduce)", "(pointer: coarse)"];
    const params = simulationParams("BOTYARD_WEB_MEDIA", { runs: 20, steps: 60 });
    await forEachSeed("BOTYARD_WEB_MEDIA", params, (_seed, random) => {
      media = fakeMedia();
      vi.stubGlobal("matchMedia", media.matchMedia);
      let next = 0;
      let probes: { id: number; query: string }[] = [];
      let setProbes: (p: { id: number; query: string }[]) => void = () => {};
      function Host() {
        const [list, set] = useState(probes);
        setProbes = set;
        return <>{list.map((p) => <Probe key={p.id} id={p.id} query={p.query} />)}</>;
      }
      const view = render(<Host />);
      const update = (list: typeof probes) => {
        probes = list;
        act(() => setProbes(list));
      };
      for (let step = 0; step < params.steps; step++) {
        const op = pickInt(random, 4);
        if (op === 0 || probes.length === 0) update([...probes, { id: next++, query: pickOne(random, QUERIES) }]);
        else if (op === 1) update(probes.filter((_, i) => i !== pickInt(random, probes.length)));
        else if (op === 2) {
          // Same component, new query string.
          const at = pickInt(random, probes.length);
          update(probes.map((p, i) => (i === at ? { ...p, query: pickOne(random, QUERIES) } : p)));
        } else act(() => media.set(pickOne(random, QUERIES), random() < 0.5));

        for (const query of QUERIES) {
          const users = probes.filter((p) => p.query === query).length;
          expect(media.listenersFor(query), `listeners for ${query}`).toBe(users > 0 ? 1 : 0);
        }
        for (const p of probes) {
          const shown = view.container.querySelector(`[data-probe="${p.id}"]`)!;
          expect(shown.getAttribute("data-query")).toBe(p.query);
          expect(shown.textContent).toBe(media.matchMedia(p.query).matches ? "yes" : "no");
        }
      }
      view.unmount();
      expect(media.listenerCount()).toBe(0);
      expect(listenedMediaQueries()).toEqual([]);
    });
  });
});
