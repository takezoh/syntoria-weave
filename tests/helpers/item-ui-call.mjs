import {createItemToolClient} from '../../lib/ui/effects/item-client.ts';
import {createItemWidgetHost} from './item-widget-host.mjs';

const FIXED_READ_TIME = '2026-10-03T00:00:00.000Z';

/**
 * The widget's `call` over the real Item service: the item client adapter talks to the Item tools through a
 * host stub, and the tools run against the Fake Item store. Widget command names are the only names used here.
 */
export async function createItemUiCall(state, options) {
  const host = await createItemWidgetHost(state, options);
  const stubHost = {
    request: async (method, params) => host.invoke(params.name, params.arguments),
    notify() {},
    registerRequestHandler: () => () => {},
    subscribe: () => () => {},
    subscribeContext: () => () => {},
    dispose() {},
  };
  // The client clock is fixed so read times and deferral comparisons are exact across repeated results.
  const call = createItemToolClient(stubHost, Promise.resolve(), undefined, () => FIXED_READ_TIME);
  return {call, host};
}
