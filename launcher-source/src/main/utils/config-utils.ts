import { AppConfig } from "../../shared/types";
import { ContextProvider } from "../context-provider";
import { eventBus } from "../events/EventBus";
import { EventType } from "../events/types";
/* eslint-disable no-restricted-imports */
import store, {
  setConfig as storeSetConfig,
  deleteConfig as storeDeleteConfig,
} from "../store";
/* eslint-enable no-restricted-imports */

// A power loss or failed write must not leave only one half of the
// scheduled game/service selection saved. Conf commits an object in one write.
export function setPatchLaunchConfig(
  selection: Pick<
    AppConfig,
    "activeGame" | "serviceChannel" | "patchReservations"
  >,
) {
  const context = ContextProvider.get();
  const previous = context?.getConfig() as AppConfig | undefined;
  store.set(selection);
  if (!context || !previous) return;
  for (const [key, newValue] of Object.entries(selection)) {
    const oldValue = previous[key];
    if (oldValue !== newValue)
      void eventBus.emit(EventType.CONFIG_CHANGE, context, {
        key,
        oldValue,
        newValue,
      });
  }
}

/**
 * Sets a configuration value and broadcasts the change event via EventBus.
 */
export function setConfigWithEvent(key: string, value: unknown) {
  const context = ContextProvider.get();
  let oldValue: unknown = undefined;

  if (context) {
    const currentConfig = context.getConfig() as AppConfig;
    oldValue = currentConfig[key as keyof AppConfig];
  }

  // Update Store
  storeSetConfig(key, value);

  // Broadcast Event
  if (context) {
    eventBus.emit(EventType.CONFIG_CHANGE, context, {
      key,
      oldValue,
      newValue: value,
    });
  }
}

/**
 * Deletes a configuration value and broadcasts the delete event.
 */
export function deleteConfigWithEvent(key: string) {
  const context = ContextProvider.get();
  let oldValue: unknown = undefined;

  if (context) {
    const currentConfig = context.getConfig() as AppConfig;
    oldValue = currentConfig[key as keyof AppConfig];
  }

  // Update Store
  storeDeleteConfig(key);

  // Broadcast Event
  if (context) {
    eventBus.emit(EventType.CONFIG_DELETE, context, {
      key,
      oldValue,
    });
  }
}
