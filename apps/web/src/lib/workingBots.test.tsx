/**
 * useWorkingBots wakes only the rows of the conversation an event is about, and none at all when
 * the event changes nothing (a replayed event, a turn check that agrees).
 */
import { act, render } from "@testing-library/react";
import { memo, useState } from "react";
import { afterEach, expect, it } from "vitest";
import { dispatchWorkspaceEvent, resetWorkingBots, syncWorkingBots, useWorkingBots, workingBotListeners } from "./events.ts";

afterEach(() => resetWorkingBots());

const working = (conversationId: string, botId: string, active: boolean) =>
  act(() => dispatchWorkspaceEvent({ type: "bot.working", conversationId, botId, active }));

it("redraws only the row whose conversation changed, and nothing for an event that changes nothing", () => {
  const renders = new Map<string, number>();
  const seen = new Map<string, ReadonlySet<string>>();
  const Row = memo(function Row({ id }: { id: string }) {
    const bots = useWorkingBots(id);
    renders.set(id, (renders.get(id) ?? 0) + 1);
    seen.set(id, bots);
    return <li>{id}: {[...bots].join(",")}</li>;
  });
  const ids = Array.from({ length: 200 }, (_, i) => `c${i}`);
  render(<ul>{ids.map((id) => <Row key={id} id={id} />)}</ul>);
  renders.clear();

  working("c7", "b1", true);
  expect([...renders]).toEqual([["c7", 1]]);
  const set = seen.get("c7");
  expect([...set!]).toEqual(["b1"]);

  // The same news again (a reconnect replays events): nobody redraws, the set is the same object.
  renders.clear();
  working("c7", "b1", true);
  working("c9", "b1", false);
  act(() => syncWorkingBots("c7", { botId: "b1" }, Date.now() + 1));
  expect(renders.size).toBe(0);
  expect(seen.get("c7")).toBe(set);

  working("c7", "b1", false);
  expect([...renders]).toEqual([["c7", 1]]);
  expect(seen.get("c7")!.size).toBe(0);
});

it("subscribes once per row however often it re-renders, and lets go on unmount", () => {
  let bump = () => {};
  function Row({ id }: { id: string }) {
    const [, set] = useState(0);
    bump = () => set((n) => n + 1);
    return <span>{useWorkingBots(id).size}</span>;
  }
  const view = render(<><Row id="a" /><Row id="a" /><Row id="b" /></>);
  for (let i = 0; i < 10; i++) act(() => bump());
  expect(workingBotListeners()).toEqual(new Map([["a", 2], ["b", 1]]));
  working("b", "x", true);
  expect(view.container.textContent).toBe("001");
  view.unmount();
  expect(workingBotListeners().size).toBe(0);
});
