import { useCallback, useEffect, useReducer } from "react";
import { applyEvent, type ClientCommand, type RunEvent, type RunState } from "@orca/shared";
import { addToFeeds, type Feeds } from "./feed";
import type { RunSource } from "./source";

interface Shown {
  state: RunState | undefined;
  feeds: Feeds;
}

const reducer = (shown: Shown, event: RunEvent): Shown => {
  const state = applyEvent(shown.state, event);
  // Unchanged: an event that was already applied, so its line is in the feed too.
  if (!state || state === shown.state) return shown;
  return { state, feeds: addToFeeds(shown.feeds, event, state) };
};

export function useRun(source: RunSource) {
  const [{ state, feeds }, dispatch] = useReducer(reducer, { state: undefined, feeds: {} });

  useEffect(() => source.subscribe(dispatch), [source]);

  const send = useCallback((command: ClientCommand) => source.send(command), [source]);

  return { state, feeds, send };
}
