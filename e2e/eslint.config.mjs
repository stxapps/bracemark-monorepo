import baseConfig from '../eslint.config.mjs';

export default [...baseConfig, { ignores: ['.artifacts/**', 'baselines/**'] }];
