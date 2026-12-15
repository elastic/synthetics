/**
 * MIT License
 *
 * Copyright (c) 2020-present, Elastic NV
 *
 * Permission is hereby granted, free of charge, to any person obtaining a copy
 * of this software and associated documentation files (the "Software"), to deal
 * in the Software without restriction, including without limitation the rights
 * to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
 * copies of the Software, and to permit persons to whom the Software is
 * furnished to do so, subject to the following conditions:
 *
 * The above copyright notice and this permission notice shall be included in
 * all copies or substantial portions of the Software.
 *
 * THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
 * IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
 * FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
 * AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
 * LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
 * OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN
 * THE SOFTWARE.
 *
 */

import { join } from 'path';
import { mkdtemp, rm, writeFile } from 'fs/promises';
import { devices } from 'playwright-core';
import { Server } from './utils/server';
import { CLIMock } from './utils/test-config';
import { THROTTLING_WARNING_MSG, safeNDJSONParse } from '../src/helpers';

describe('CLI', () => {
  let server: Server;
  let serverParams: { url: string };
  beforeAll(async () => {
    server = await Server.create({ tls: false });
    serverParams = { url: server.TEST_PAGE };
  });
  afterAll(async () => await server.close());

  const FIXTURES_DIR = join(__dirname, 'fixtures');

  // jest by default sets NODE_ENV to `test`
  const originalNodeEnv = process.env['NODE_ENV'];

  afterEach(() => {
    process.env['NODE_ENV'] = originalNodeEnv;
  });

  const getJourneyStart = output => {
    return getEvent(output, 'journey/start');
  };

  const getStepEnd = output => {
    return getEvent(output, 'step/end');
  };

  const getEvent = (output, eventName) => {
    const parsedLines = output
      .split('\n')
      .filter(line => !!line)
      .map(JSON.parse);
    return parsedLines.find(e => e.type === eventName);
  };

  describe('custom bundle loaders', () => {
    let projectDir: string;
    const png =
      'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a0E0AAAAASUVORK5CYII=';

    beforeEach(async () => {
      projectDir = await mkdtemp(join(__dirname, 'bundle-loaders-'));
      await Promise.all(
        ['b64', 'url', 'bin'].map(ext =>
          writeFile(
            join(projectDir, `image.${ext}`),
            Buffer.from(png, 'base64')
          )
        )
      );
      await writeFile(
        join(projectDir, 'image.journey.ts'),
        `import assert from 'node:assert/strict';
import { journey } from '../../';
import base64 from './image.b64';
import dataurl from './image.url';
import binary from './image.bin';
assert.equal(base64, ${JSON.stringify(png)});
assert.equal(dataurl, 'data:image/png;base64,' + base64);
assert.deepEqual(Buffer.from(binary), Buffer.from(base64, 'base64'));
journey('image', () => {});
`
      );
    });

    afterEach(async () => {
      await rm(projectDir, { recursive: true, force: true });
    });

    it('loads binary assets from their original bytes and evaluates the config once', async () => {
      await writeFile(
        join(projectDir, 'synthetics.config.ts'),
        `let calls = 0;
export default async () => {
  if (++calls > 1) throw new Error('Config ran more than once');
  return { bundler: { loader: { '.b64': 'base64', '.url': 'dataurl', '.bin': 'binary' } } };
};`
      );
      const cli = new CLIMock()
        .args(['--dry-run', '.'])
        .run({ cwd: projectDir });
      expect(await cli.exitCode).toBe(0);
    });

    it('reports the config error before it imports journey assets', async () => {
      await writeFile(
        join(projectDir, 'synthetics.config.ts'),
        `export default () => { throw new Error('Cannot read asset config'); };`
      );
      const cli = new CLIMock()
        .args(['--dry-run', '.'])
        .run({ cwd: projectDir });
      expect(await cli.exitCode).toBe(1);
      expect(cli.stderr()).toContain('Cannot read asset config');
    });
  });

  describe('for inline tests', () => {
    it('runs inline tests', async () => {
      const cli = new CLIMock()
        .stdin(
          `step('check h2', async () => {
          await page.goto(params.url, { timeout: 1500 });
          const sel = await page.waitForSelector('h2.synthetics', { timeout: 1500 });
          expect(await sel.textContent()).toBe("Synthetics test page");
        })`
        )
        .args(['--inline', '--params', JSON.stringify(serverParams)])
        .run();
      await cli.waitFor('Journey: inline');
      expect(await cli.exitCode).toBe(0);
    });

    it('provides request context', async () => {
      const cli = new CLIMock()
        .stdin(
          `step('check body', async () => {
          const resp = await request.get(params.url);
          expect((await resp.body()).toString()).toMatch(/Synthetics/);
        })`
        )
        .args(['--inline', '--params', JSON.stringify(serverParams)])
        .run();
      expect(await cli.exitCode).toBe(0);
    });

    it('runs inline api monitor (legacy step statements) without a browser', async () => {
      // Mirrors how Heartbeat actually invokes the CLI for Fleet/Kibana `api`
      // monitors: legacy `step()` statements (no `import`/`apiJourney(...)`),
      // with ELASTIC_SYNTHETICS_MONITOR_TYPE=api as the only signal that this
      // is an API journey, not a browser one.
      const cli = new CLIMock()
        .stdin(
          `step('check body', async () => {
          const resp = await request.get(params.url);
          expect((await resp.body()).toString()).toMatch(/Synthetics/);
        })`
        )
        .args([
          '--inline',
          '--rich-events',
          '--params',
          JSON.stringify(serverParams),
        ])
        .run({
          env: { ...process.env, ELASTIC_SYNTHETICS_MONITOR_TYPE: 'api' },
        });
      await cli.waitFor('journey/end');
      const output = cli.buffer().join('\n');
      expect(getEvent(output, 'journey/network_info')).toBeTruthy();
      expect(getEvent(output, 'screenshot/block')).toBeFalsy();
      expect(await cli.exitCode).toBe(0);
    });

    it('runs inline api monitor via --inline-api without a browser', async () => {
      // Same as above, but opting in with a flag instead of the
      // Heartbeat-only ELASTIC_SYNTHETICS_MONITOR_TYPE env var, for callers
      // invoking the CLI by hand.
      const cli = new CLIMock()
        .stdin(
          `step('check body', async () => {
          const resp = await request.get(params.url);
          expect((await resp.body()).toString()).toMatch(/Synthetics/);
        })`
        )
        .args([
          '--inline',
          '--inline-api',
          '--rich-events',
          '--params',
          JSON.stringify(serverParams),
        ])
        .run();
      await cli.waitFor('journey/end');
      const output = cli.buffer().join('\n');
      expect(getEvent(output, 'journey/network_info')).toBeTruthy();
      expect(getEvent(output, 'screenshot/block')).toBeFalsy();
      expect(await cli.exitCode).toBe(0);
    });

    it('generate mfa totp token', async () => {
      const cli = new CLIMock()
        .stdin(
          `step('gen mfa totp', async () => {
          const token = mfa.totp('FLIIOLP3IR3W');
          expect(token.length).toBe(6);
        })`
        )
        .args(['--inline', '--params', JSON.stringify(serverParams)])
        .run();
      expect(await cli.exitCode).toBe(0);
    });

    it('exit with 1 on syntax errors', async () => {
      const cli = new CLIMock()
        .stdin(`step('syntax error', async () => {}})`)
        .args(['--inline', '--rich-events'])
        .run();
      expect(await cli.exitCode).toBe(1);
    });

    it('treat reference error as journey error', async () => {
      const cli = new CLIMock()
        .stdin(`apinotfound('fail', async () => {})`)
        .args(['--inline', '--rich-events'])
        .run();
      await cli.waitFor('journey/end');
      expect(cli.output()).toContain('apinotfound is not defined');
      expect(await cli.exitCode).toBe(0);
    });

    it('runs inline apiJourney module with ESM imports', async () => {
      const cli = new CLIMock()
        .stdin(
          `import { apiJourney, step, expect } from '@elastic/synthetics';
apiJourney('inline api', ({ request, params }) => {
  step('fetch', async () => {
    const r = await request.get(params.url);
    expect(r.status()).toBe(200);
  });
});`
        )
        .args(['--inline', '--params', JSON.stringify(serverParams)])
        .run();
      await cli.waitFor('Journey: inline api');
      expect(await cli.exitCode).toBe(0);
    });

    it('runs inline journey module with ESM imports', async () => {
      const cli = new CLIMock()
        .stdin(
          `import { journey, step, expect } from '@elastic/synthetics';
journey('inline browser', ({ page, params }) => {
  step('check h2', async () => {
    await page.goto(params.url, { timeout: 1500 });
    const sel = await page.waitForSelector('h2.synthetics', { timeout: 1500 });
    expect(await sel.textContent()).toBe('Synthetics test page');
  });
});`
        )
        .args(['--inline', '--params', JSON.stringify(serverParams)])
        .run();
      await cli.waitFor('Journey: inline browser');
      expect(await cli.exitCode).toBe(0);
    });

    it('does not load a configuration file without a config param', async () => {
      const output = async () => {
        const cli = new CLIMock()
          .stdin(`step('fake step', async () => {})`)
          .args(['--reporter', 'json', '--inline'])
          .run({ cwd: FIXTURES_DIR });
        await cli.waitFor('journey/start');
        expect(await cli.exitCode).toBe(0);
        return getJourneyStart(cli.output());
      };

      expect((await output()).payload).not.toMatchObject({
        params: { url: 'non-dev' },
      });
      process.env['NODE_ENV'] = 'development';
      expect((await output()).payload).not.toMatchObject({
        params: { url: 'dev' },
      });
    });
  });

  it('run suites and exit with 0', async () => {
    const cli = new CLIMock()
      .args([join(FIXTURES_DIR, 'fake.journey.ts')])
      .run();
    await cli.waitFor('Journey: fake journey');
    expect(cli.output()).toContain('fake journey');
    expect(await cli.exitCode).toBe(0);
  });

  it('run suites and exit with 1', async () => {
    const cli = new CLIMock()
      .args([join(FIXTURES_DIR, 'error.journey.ts')])
      .run();
    await cli.waitFor('boom');
    expect(await cli.exitCode).toBe(1);
  });

  it('runs a browser test with request correctly', async () => {
    const cli = new CLIMock(false)
      .args([
        join(FIXTURES_DIR, 'browser-with-api.journey.ts'),
        '--params',
        JSON.stringify(serverParams),
      ])
      .run();
    await cli.waitFor('Journey: browser with request');
    expect(cli.output()).toContain('browser with request');
    expect(await cli.exitCode).toBe(0);
  });

  it('runs the suites with --quiet-exit-code, always exiting with 0', async () => {
    const cli = new CLIMock()
      .args([join(FIXTURES_DIR, 'error.journey.ts'), '--quiet-exit-code'])
      .run();
    await cli.waitFor('boom');
    expect(await cli.exitCode).toBe(0);
  });

  it('produce json with reporter=json flag', async () => {
    const cli = new CLIMock()
      .args([join(FIXTURES_DIR, 'fake.journey.ts'), '--reporter', 'json'])
      .run();
    await cli.waitFor('fake journey');
    expect(await cli.exitCode).toBe(0);
    /**
     * The json reporter writes one event per line, but the OS may
     * deliver multiple events in a single `data` chunk on stdout. Parse
     * each captured line independently and look for `journey/start`
     * rather than calling `JSON.parse` on the last raw chunk, which is
     * order-and-flush-dependent and flakes on Linux CI.
     */
    const tryParse = (line: string) => {
      try {
        return JSON.parse(line);
      } catch {
        return null;
      }
    };
    const journeyStart = cli
      .buffer()
      .map(tryParse)
      .find(e => e?.type === 'journey/start');
    expect(journeyStart?.journey).toEqual({
      id: 'fake journey',
      name: 'fake journey',
    });
  });

  it('mimick new heartbeat with `--rich-events` flag', async () => {
    const cli = new CLIMock()
      .args([
        join(FIXTURES_DIR, 'example.journey.ts'),
        '--rich-events',
        '--params',
        JSON.stringify(serverParams),
      ])
      .run();
    await cli.waitFor('journey/end');
    expect(await cli.exitCode).toBe(0);

    const data = safeNDJSONParse(cli.buffer());
    const screenshotRef = data.find(
      ({ type }) => type === 'step/screenshot_ref'
    );
    expect(screenshotRef).toBeDefined();

    const networkData = data.find(
      ({ type }) => type === 'journey/network_info'
    );
    expect(networkData).toBeDefined();

    const traceData = data.find(({ type }) => type === 'step/metrics');
    expect(traceData).toBeDefined();
  });

  it('override screenshots with `--rich-events` flag', async () => {
    const cli = new CLIMock()
      .args([
        join(FIXTURES_DIR, 'fake.journey.ts'),
        '--rich-events',
        '--screenshots',
        'off',
      ])
      .run();
    await cli.waitFor('journey/end');
    const screenshots = safeNDJSONParse(cli.buffer()).find(
      ({ type }) => type === 'step/screenshot_ref'
    );
    expect(screenshots).not.toBeDefined();
    expect(await cli.exitCode).toBe(0);
  });

  it('screenshots with device emulation', async () => {
    const cli = new CLIMock()
      .args([
        join(FIXTURES_DIR, 'fake.journey.ts'),
        '--rich-events',
        '--config',
        join(FIXTURES_DIR, 'synthetics.config.ts'),
      ])
      .run();
    await cli.waitFor('journey/end');
    const data = safeNDJSONParse(cli.buffer());
    const screenshotRef = data.find(
      ({ type }) => type === 'step/screenshot_ref'
    );
    const screenshotBlocks = data.filter(
      ({ type }) => type === 'screenshot/block'
    );
    expect(screenshotRef).toBeDefined();
    expect(screenshotBlocks.length).toBe(64);
    expect(await cli.exitCode).toBe(0);
  });

  it('params wins over config params', async () => {
    const cli = new CLIMock()
      .args([
        join(FIXTURES_DIR, 'example.journey.ts'),
        '--reporter',
        'json',
        '--config',
        join(FIXTURES_DIR, 'synthetics.config.ts'),
        '-p',
        '{"url": "suite-url"}',
      ])
      .run();
    await cli.waitFor('step/end');
    expect(await cli.exitCode).toBe(1);
    const [output] = safeNDJSONParse(cli.output());
    expect(output.error.stack).toContain('suite-url');
  });

  it('throw error on modifying params', async () => {
    const cli = new CLIMock()
      .args([
        join(FIXTURES_DIR, 'params-error.journey.ts'),
        '--reporter',
        'json',
      ])
      .run();
    expect(await cli.exitCode).toBe(1);
    const [output] = safeNDJSONParse([cli.output()]);
    expect(output.error).toMatchObject({
      name: 'TypeError',
      message: 'Cannot add property foo, object is not extensible',
    });
  });

  it('support capability flag', async () => {
    const cli = new CLIMock()
      .args([
        join(FIXTURES_DIR, 'example.journey.ts'),
        '--params',
        JSON.stringify(serverParams),
        '--reporter',
        'json',
        '--capability',
        'metrics',
      ])
      .run();
    await cli.waitFor('step/end');
    const output = getStepEnd(cli.output());
    expect(output.payload.pagemetrics).toBeDefined();
    expect(await cli.exitCode).toBe(0);
  });

  it('show warn for unknown capability flag', async () => {
    const cli = new CLIMock()
      .args([
        join(FIXTURES_DIR, 'fake.journey.ts'),
        '--reporter',
        'json',
        '--capability',
        'unknown',
      ])
      .run();
    try {
      await cli.exitCode;
    } catch (e) {
      expect(e.message).toMatch('Missing capability "unknown"');
    }
  });

  it('run expect assertions with type check', async () => {
    // flag turns on type checking
    process.env['TS_NODE_TYPE_CHECK'] = 'true';
    const cli = new CLIMock()
      .args([
        join(FIXTURES_DIR, 'expect.journey.ts'),
        '--match',
        'expect extends',
      ])
      .run();
    expect(await cli.exitCode).toBe(0);
    process.env['TS_NODE_TYPE_CHECK'] = 'false';
  });

  it('error on unsupported expect assertions', async () => {
    const cli = new CLIMock()
      .args([
        join(FIXTURES_DIR, 'expect.journey.ts'),
        '--match',
        'expect unsupported',
      ])
      .run();
    expect(await cli.exitCode).toBe(1);
  });

  describe('TLS site with self-signed cert', () => {
    let tlsServer: Server;
    let cliArgs: Array<string>;

    beforeAll(async () => {
      tlsServer = await Server.create({ tls: true });
      cliArgs = [
        join(FIXTURES_DIR, 'example.journey.ts'),
        '--params',
        JSON.stringify({ url: tlsServer.TEST_PAGE }),
        '--reporter',
        'json',
      ];
    });

    afterAll(async () => await tlsServer.close());

    it('fails by default', async () => {
      const cli = new CLIMock().args(cliArgs).run();
      expect(await cli.exitCode).toBe(1);

      const journeyEnd = safeNDJSONParse(cli.buffer()).find(
        ({ type }) => type === 'journey/end'
      );

      expect(journeyEnd.journey).toEqual(
        expect.objectContaining({ status: 'failed' })
      );
    });

    it('succeeds with --ignore-https-errors', async () => {
      const cli = new CLIMock()
        .args(cliArgs.concat('--ignore-https-errors'))
        .run();
      expect(await cli.exitCode).toBe(0);

      const journeyEnd = safeNDJSONParse(cli.buffer()).find(
        ({ type }) => type === 'journey/end'
      );

      expect(journeyEnd.journey).toEqual(
        expect.objectContaining({ status: 'succeeded' })
      );
    });

    it('succeeds with --playwright-options', async () => {
      const cli = new CLIMock()
        .args(
          cliArgs.concat(
            '--playwright-options',
            JSON.stringify({ ignoreHTTPSErrors: true })
          )
        )
        .run();
      expect(await cli.exitCode).toBe(0);

      const journeyEnd = safeNDJSONParse(cli.buffer()).find(
        ({ type }) => type === 'journey/end'
      );

      expect(journeyEnd.journey).toEqual(
        expect.objectContaining({ status: 'succeeded' })
      );
    });

    it('succeeds with --certificate-error-spki-allowlist', async () => {
      const cli = new CLIMock()
        .args(
          cliArgs.concat(
            '--certificate-error-spki-allowlist',
            join(FIXTURES_DIR, 'ca', 'selfsigned.cert')
          )
        )
        .run();
      expect(await cli.exitCode).toBe(0);

      const journeyEnd = safeNDJSONParse(cli.buffer()).find(
        ({ type }) => type === 'journey/end'
      );

      expect(journeyEnd.journey).toEqual(
        expect.objectContaining({ status: 'succeeded' })
      );
    });
  });

  describe('Throttling', () => {
    let cliArgs: Array<string>;
    beforeAll(async () => {
      cliArgs = ['--reporter', 'json', '--inline'];
    });

    it('warns on --no-throttling', async () => {
      const cli = new CLIMock()
        .stdin(`step('fake step', async () => {})`)
        .args(cliArgs.concat('--no-throttling'))
        .run();
      expect(await cli.exitCode).toBe(0);
      const output = cli.stderr();
      expect(output).toContain(THROTTLING_WARNING_MSG);
    });

    it('warns on --throttling setting', async () => {
      const cli = new CLIMock()
        .stdin(`step('fake step', async () => {})`)
        .args(cliArgs.concat('--throttling', JSON.stringify({ upload: 10 })))
        .run();
      expect(await cli.exitCode).toBe(0);
      const output = cli.stderr();
      expect(output).toContain(THROTTLING_WARNING_MSG);
    });
  });

  describe('playwright options', () => {
    it('pass playwright options to runner', async () => {
      const cli = new CLIMock()
        .args([
          join(FIXTURES_DIR, 'pwoptions.journey.ts'),
          '--reporter',
          'json',
          '--config',
          join(FIXTURES_DIR, 'synthetics.config.ts'),
        ])
        .run();
      await cli.waitFor('step/end');
      const [output] = safeNDJSONParse(cli.output());
      expect(await cli.exitCode).toBe(0);
      expect(output.step).toMatchObject({
        status: 'succeeded',
      });
    });

    it('allows overwriting playwright options with --playwright-options', async () => {
      const cli = new CLIMock()
        .args([
          join(FIXTURES_DIR, 'pwoptions.journey.ts'),
          '--reporter',
          'json',
          '--config',
          join(FIXTURES_DIR, 'synthetics.config.ts'),
          '--playwright-options',
          JSON.stringify({
            ...devices['iPad Pro 11'],
          }),
        ])
        .run();
      await cli.waitFor('step/end');
      const output = cli.output();
      expect(await cli.exitCode).toBe(1);
      expect(JSON.parse(output).step).toMatchObject({
        status: 'failed',
      });
    });
  });

  describe('TOTP token', () => {
    async function runTotp(args) {
      const cli = new CLIMock().args(['totp', ...args]).run({});
      await cli.exitCode;
      return cli.stderr();
    }

    it('error when secret is not provided', async () => {
      const output = await runTotp('');
      expect(output).toContain(`error: missing required argument 'secret'`);
    });

    it('generates otp token', async () => {
      const output = await runTotp('FLIIOLP3IR3W');
      expect(output).toContain('OTP Token: ');
    });
  });
});
