// Plain Node, for a spec that loads Node-side code (share-dev-bundle.spec.ts
// loads metro.config.js) — with the one patch jest-expo's own environment
// carries (jest-expo/src/preset/nativeEnvironment.js).
//
// jest-expo's setup file runs in every environment, so Expo's lazy globals
// (`fetch`, `structuredClone`, `__ExpoImportMetaRegistry`, …) are installed here
// too: getters that `require()` their implementation on first read. From Jest
// 30.4, teardown clears mocks by reading every enumerable global, which runs
// those requires after the test has ended — "You are trying to `require` a file
// outside of the scope of the test code". Skipping accessor properties, as
// jest-expo does, leaves the lazy globals unevaluated.
const { TestEnvironment } = require('jest-environment-node');

class NodeEnvironment extends TestEnvironment {
  constructor(config, context) {
    super(config, context);
    const mocker = this.moduleMocker;
    mocker.clearMocksOnScope = function clearMocksOnScope(scope) {
      for (const key of Object.keys(scope)) {
        const descriptor = Object.getOwnPropertyDescriptor(scope, key);
        if (!descriptor || typeof descriptor.get === 'function') continue;
        const value = descriptor.value;
        if (
          value != null &&
          (typeof value === 'object' || typeof value === 'function') &&
          '_isMockFunction' in value &&
          mocker.isMockFunction(value) &&
          typeof value.mockClear === 'function'
        ) {
          value.mockClear();
        }
      }
    };
  }
}

module.exports = NodeEnvironment;
module.exports.TestEnvironment = NodeEnvironment;
