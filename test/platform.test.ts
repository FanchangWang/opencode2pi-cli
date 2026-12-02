import { expect, test } from 'bun:test';

import { dataDirectory, resolveDataDirectory } from '../src/platform.ts';
import { locateOpencode, MIN_VERSION, runtimeCandidates } from '../src/runtime.ts';
import { parseWindowsProxy } from '../src/system-proxy.ts';

test('platform paths preserve macOS data and locate Windows and Linux data', () => {
  expect(dataDirectory('darwin', {}, '/Users/test')).toBe('/Users/test/Library/Application Support/opencode2pi-cli');
  expect(dataDirectory('win32', { APPDATA: 'C:\\Users\\测试\\AppData\\Roaming' }, 'C:\\Users\\测试')).toBe('C:\\Users\\测试\\AppData\\Roaming\\opencode2pi-cli');
  expect(dataDirectory('win32', {}, 'C:\\Users\\Test')).toBe('C:\\Users\\Test\\AppData\\Roaming\\opencode2pi-cli');
  expect(dataDirectory('linux', { XDG_CONFIG_HOME: '/tmp/config' }, '/home/test')).toBe('/tmp/config/opencode2pi-cli');
});

test('the data directory override wins over the platform default', () => {
  expect(resolveDataDirectory({ OPENCODE_ZEN_CLI_DATA_DIR: '/tmp/zen-cli' })).toBe('/tmp/zen-cli');
  expect(resolveDataDirectory({ OPENCODE_ZEN_CLI_DATA_DIR: '   ' })).toBe(dataDirectory());
});

test('runtime discovery resolves only what PATH provides for opencode', () => {
  expect(runtimeCandidates()).toEqual(['opencode']);
});

test('the newest install that answers a version probe is used', async () => {
  const versions: Record<string, string> = { '/usr/local/bin/opencode': '2.3.9', '/home/test/.opencode/bin/opencode': '2.4.3', '/opt/homebrew/bin/opencode': '2.5.0-beta.1', '/broken/bin/opencode': 'not-a-version' };
  const found = await locateOpencode({ candidates: Object.keys(versions), probe: async file => versions[file]! });
  expect(found).toEqual({ file: '/opt/homebrew/bin/opencode', version: '2.5.0-beta.1' });
});

test('an OpenCode older than the v2 protocol this bridge speaks is refused by name', async () => {
  const versions: Record<string, string> = { '/usr/local/bin/opencode': '2.4.0' };
  await expect(locateOpencode({ candidates: Object.keys(versions), probe: async file => versions[file]! }))
    .rejects.toThrow(new RegExp(`2\\.4\\.0 太旧.*${MIN_VERSION.replaceAll('.', '\\.')}`));
});

test('a missing or unusable OpenCode is reported with every candidate tried', async () => {
  await expect(locateOpencode({ candidates: ['/usr/local/bin/opencode'], probe: async () => { throw Object.assign(new Error('spawn ENOENT'), { code: 'ENOENT' }); } }))
    .rejects.toThrow(/未找到可用的 OpenCode[\s\S]*\/usr\/local\/bin\/opencode: ENOENT/);
  await expect(locateOpencode({ candidates: ['/opt/oc.cmd'], probe: async () => 'not-a-version' })).rejects.toThrow(/无法识别的版本输出/);
});

test('Windows manual proxy accepts shared and per-protocol addresses', () => {
  const shared = parseWindowsProxy({ ProxyEnable: 1, ProxyServer: '127.0.0.1:7890' });
  expect(shared.HTTPS_PROXY).toBe('http://127.0.0.1:7890');
  expect(parseWindowsProxy({ ProxyEnable: 1, ProxyServer: 'localhost:80' }).HTTPS_PROXY).toBe('http://localhost');
  expect(shared.no_proxy).toBe('localhost,127.0.0.1,::1');
  const split = parseWindowsProxy({ ProxyEnable: 1, ProxyServer: 'http=127.0.0.1:7890;https=127.0.0.1:7891;socks=127.0.0.1:7892' });
  expect(split.HTTP_PROXY).toBe('http://127.0.0.1:7890');
  expect(split.HTTPS_PROXY).toBe('http://127.0.0.1:7891');
  for (const settings of [{ ProxyEnable: 0 }, { ProxyEnable: 1, ProxyServer: 'socks=localhost:7890' }, { ProxyEnable: 1, ProxyServer: 'localhost:99999' }])
    expect(() => parseWindowsProxy(settings)).toThrow();
});