import { useSyncExternalStore } from "react";

export type EventLinkTransportStatus =
  | "disconnected"
  | "connecting"
  | "connected";

export interface EventLinkBridgeState {
  transportStatus: EventLinkTransportStatus;
  ledStageConnected: boolean;
  duckRatio: number;
  reconnectNonce: number;
}

class EventLinkStore {
  private state: EventLinkBridgeState = {
    transportStatus: "disconnected",
    ledStageConnected: false,
    duckRatio: 1.0,
    reconnectNonce: 0
  };

  private listeners = new Set<() => void>();

  public getState = (): EventLinkBridgeState => this.state;

  public subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  };

  public setState(partial: Partial<EventLinkBridgeState>): void {
    this.state = { ...this.state, ...partial };
    this.listeners.forEach((listener) => listener());
  }

  public triggerReconnect(): void {
    this.setState({
      transportStatus: "connecting",
      ledStageConnected: false,
      reconnectNonce: this.state.reconnectNonce + 1
    });
  }

  public resetForTests(): void {
    this.state = {
      transportStatus: "disconnected",
      ledStageConnected: false,
      duckRatio: 1.0,
      reconnectNonce: 0
    };
    this.listeners.forEach((listener) => listener());
  }
}

export const eventLinkStore = new EventLinkStore();

export function useEventLinkState(): EventLinkBridgeState {
  return useSyncExternalStore(
    eventLinkStore.subscribe,
    eventLinkStore.getState,
    eventLinkStore.getState
  );
}
