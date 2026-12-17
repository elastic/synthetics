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

import { Gatherer } from '../../src/core/gatherer';
import { NetworkManager } from '../../src/plugins/network';
import { Server } from '../utils/server';
import { wsEndpoint } from '../utils/test-config';

describe('network', () => {
  let server: Server;
  beforeAll(async () => {
    server = await Server.create();
  });
  afterAll(async () => {
    await server.close();
  });

  const delay = ms => new Promise(resolve => setTimeout(resolve, ms));

  it('handles failures from optional network metadata collection', async () => {
    const network = new NetworkManager({} as any);
    const page = { once: jest.fn() };

    (network as any)._addBarrier(
      page,
      Promise.reject(
        new Error('Target page, context or browser has been closed')
      )
    );

    // allow the event loop time to process the promise callbacks
    await delay(0);

    expect((network as any)._barrierPromises.size).toBe(0);
  });

  it('stops recording network events on stop', async () => {
    const driver = await Gatherer.setupDriver({ wsEndpoint });
    const network = new NetworkManager(driver);
    await network.start();
    await driver.page.goto(server.TEST_PAGE, { waitUntil: 'networkidle' });
    const netinfo = await network.stop();
    const recorded = netinfo.length;
    expect(recorded).toBeGreaterThan(0);

    // Ensure no more network data was collected after calling `network.stop()`
    await driver.page.goto(server.TEST_PAGE, { waitUntil: 'networkidle' });
    expect(network.results.length).toBe(recorded);
    await Gatherer.stop();
  });

  it('should capture network info', async () => {
    const driver = await Gatherer.setupDriver({ wsEndpoint });
    const network = new NetworkManager(driver);
    await network.start();
    await driver.page.goto(server.TEST_PAGE, { waitUntil: 'networkidle' });
    const netinfo = await network.stop();
    await Gatherer.stop();
    expect(netinfo.length).toBeGreaterThan(0);
    expect(netinfo[0]).toMatchObject({
      isNavigationRequest: true,
      step: null,
      timestamp: expect.any(Number),
      url: server.TEST_PAGE,
      request: {
        url: server.TEST_PAGE,
        method: 'GET',
        body: {
          bytes: 0,
        },
        bytes: expect.any(Number),
      },
      response: {
        url: server.TEST_PAGE,
        status: 200,
        statusText: 'OK',
        body: {
          bytes: expect.any(Number),
        },
        bytes: expect.any(Number),
      },
      type: 'document',
      requestSentTime: expect.any(Number),
      loadEndTime: expect.any(Number),
      responseReceivedTime: expect.any(Number),
      resourceSize: expect.any(Number),
      transferSize: expect.any(Number),
      timings: expect.any(Object),
    });
  });

  it('not include data URL in network info', async () => {
    const driver = await Gatherer.setupDriver({ wsEndpoint });
    const network = new NetworkManager(driver);
    await network.start();
    await driver.page.goto('data:text/html,<title>Data URI test</title>');
    expect(await driver.page.content()).toContain('Data URI test');
    const netinfo = await network.stop();
    await Gatherer.stop();
    expect(netinfo).toEqual([]);
  });

  it('produce distinct events for redirects', async () => {
    const driver = await Gatherer.setupDriver({ wsEndpoint });
    const network = new NetworkManager(driver);
    await network.start();
    /**
     * Set up two level of redirects
     */
    server.setRedirect('/route1', '/route2');
    server.setRedirect('/route2', '/route3');
    server.route('/route3', (req, res) => {
      res.end('route3');
    });
    await driver.page.goto(server.PREFIX + '/route1');
    const netinfo = await network.stop();
    await Gatherer.stop();
    expect(netinfo.length).toEqual(3);
    expect(netinfo[0].response.status).toBe(302);
    expect(netinfo[1].response.status).toBe(302);
    expect(netinfo[2].response.status).toBe(200);
  });

  it('measure resource and transfer size', async () => {
    const driver = await Gatherer.setupDriver({ wsEndpoint });
    const network = new NetworkManager(driver);
    await network.start();
    server.route('/route1', (_, res) => {
      res.setHeader('Content-Type', 'text/plain');
      res.end('A'.repeat(10));
    });
    await driver.page.goto(server.PREFIX + '/route1', {
      waitUntil: 'networkidle',
    });
    const netinfo = await network.stop();
    await Gatherer.stop();
    expect(netinfo[0].response.body?.bytes).toBe(10);
    expect(netinfo[0].transferSize).toBeGreaterThan(100);
  });

  it('timings for aborted requests', async () => {
    const driver = await Gatherer.setupDriver({ wsEndpoint });
    await driver.client.send('Network.setCacheDisabled', {
      cacheDisabled: true,
    });
    const network = new NetworkManager(driver);
    await network.start();

    const delayTime = 20;
    server.route('/abort', async (req, res) => {
      await delay(delayTime + 1);
      res.destroy();
    });
    server.route('/index', async (_, res) => {
      res.setHeader('content-type', 'text/html');
      res.end(`<script src=${server.PREFIX}/abort />`);
    });

    await driver.page.goto(server.PREFIX + '/index', {
      waitUntil: 'networkidle',
    });
    const netinfo = await network.stop();
    await Gatherer.stop();
    expect(netinfo.length).toBe(2);
    expect(netinfo[1]).toMatchObject({
      url: `${server.PREFIX}/abort`,
      response: {
        mimeType: 'x-unknown',
        status: -1,
        redirectURL: '',
      },
      timings: expect.any(Object),
    });
    expect(netinfo[1].timings.total).toBeGreaterThan(delayTime);
  });

  it.each([
    {
      name: 'captures a Chromium error code before a response arrives',
      expectedCode: 'ERR_NAME_NOT_RESOLVED',
    },
    {
      name: 'omits the code when Playwright reports other failure text',
      failureText: 'inspector',
    },
  ])('$name', async ({ expectedCode, failureText }) => {
    const driver = await Gatherer.setupDriver({ wsEndpoint });
    const network = new NetworkManager(driver);
    const url = `${server.PREFIX}/dns-error`;

    try {
      if (failureText) {
        driver.context.once('requestfailed', request => {
          jest
            .spyOn(request, 'failure')
            .mockReturnValue({ errorText: failureText });
        });
      }

      await network.start();
      await driver.page.route(url, route => route.abort('namenotresolved'));
      await expect(driver.page.goto(url)).rejects.toThrow(
        'net::ERR_NAME_NOT_RESOLVED'
      );

      const netinfo = await network.stop();
      const entry = netinfo.find(entry => entry.url === url);
      expect(entry?.response.status).toBe(-1);
      expect(entry?.errorCode).toBe(expectedCode);
    } finally {
      await Gatherer.stop();
    }
  });

  it('keeps the HTTP status when the response body fails', async () => {
    const driver = await Gatherer.setupDriver({ wsEndpoint });
    const network = new NetworkManager(driver);
    const url = `${server.PREFIX}/incomplete-response`;
    server.route('/incomplete-response', (_, res) => {
      res.writeHead(200, {
        'content-type': 'text/plain',
        'content-length': '100',
        connection: 'close',
      });
      res.end('partial');
    });

    try {
      await network.start();
      await Promise.all([
        driver.context.waitForEvent(
          'requestfailed',
          request => request.url() === url
        ),
        driver.page.goto(url, { waitUntil: 'commit' }),
      ]);

      const netinfo = await network.stop();
      expect(netinfo.find(entry => entry.url === url)).toMatchObject({
        errorCode: 'ERR_CONTENT_LENGTH_MISMATCH',
        response: { status: 200 },
      });
    } finally {
      await Gatherer.stop();
    }
  });

  it('timings for chunked response', async () => {
    const driver = await Gatherer.setupDriver({ wsEndpoint });
    await driver.client.send('Network.setCacheDisabled', {
      cacheDisabled: true,
    });
    const network = new NetworkManager(driver);
    await network.start();

    const delayTime = 100;
    server.route('/chunked', async (req, res) => {
      await delay(delayTime + 1);
      res.writeHead(200, {
        'transfer-encoding': 'chunked',
        'content-type': 'application/javascript',
      });
      res.write('a');
      await delay(delayTime + 1);
      return res.end('b');
    });
    server.route('/index', async (_, res) => {
      res.setHeader('content-type', 'text/html');
      res.end(`<script src=${server.PREFIX}/chunked />`);
    });

    await driver.page.goto(server.PREFIX + '/index', {
      waitUntil: 'networkidle',
    });
    const netinfo = await network.stop();
    await Gatherer.stop();
    expect(netinfo.length).toBe(2);
    expect(netinfo[1]).toMatchObject({
      url: `${server.PREFIX}/chunked`,
      response: expect.any(Object),
      timings: expect.any(Object),
    });
    const timings = netinfo[1].timings;
    expect(timings.wait).toBeGreaterThanOrEqual(delayTime);
    expect(timings.receive).toBeGreaterThanOrEqual(delayTime);
    expect(timings.total).toBeGreaterThanOrEqual(
      timings.wait + timings.receive
    );
  });

  it('capture network data from popups', async () => {
    const driver = await Gatherer.setupDriver({
      wsEndpoint,
    });
    const { page, context } = driver;
    const network = new NetworkManager(driver);
    await network.start();

    // Simulate user flow from test page -> popup page
    await page.goto(server.TEST_PAGE);
    await page.setContent(
      '<a target=_blank rel=noopener href="/popup.html">popup</a>'
    );
    const [page1] = await Promise.all([
      context.waitForEvent('page'),
      page.click('a'),
    ]);
    await page1.waitForLoadState('load');
    expect(await page1.textContent('body')).toEqual('Not found');

    const netinfo = await network.stop();
    await Gatherer.stop();
    expect(netinfo.length).toBe(2);
    expect(netinfo).toMatchObject([
      {
        url: server.TEST_PAGE,
      },
      {
        url: `${server.PREFIX}/popup.html`,
      },
    ]);
  });

  it('cached resource timings', async () => {
    const driver = await Gatherer.setupDriver({
      wsEndpoint,
    });
    const network = new NetworkManager(driver);
    await network.start();
    const delayTime = 5;

    server.route('/test.css', async (req, res) => {
      res.writeHead(200, {
        'Content-Type': 'text/css',
        'Cache-Control': 'public, max-age=10000',
      });
      await delay(delayTime + 1);
      res.end(`body { background: green }`);
    });
    server.route('/index', async (_, res) => {
      res.setHeader('content-type', 'text/html');
      res.end(`<link rel="stylesheet" href=${server.PREFIX}/test.css />`);
    });

    await driver.page.goto(server.PREFIX + '/index');
    const [response] = await Promise.all([
      driver.page.waitForResponse('**/test.css'),
      driver.page.reload(),
    ]);
    await response.finished();

    const netinfo = await network.stop();
    await Gatherer.stop();
    const resources = netinfo.filter(req =>
      req.url.includes(`${server.PREFIX}/test.css`)
    );
    expect(resources.length).toBe(2);

    const [uncached, cached] = resources;
    expect(uncached.timings.wait).toBeGreaterThan(delayTime);
    expect(cached.timings.wait).toBeLessThan(delayTime); // served from cache
    resources.forEach(res => {
      const timing = res.timings;
      expect(timing.total).toBeGreaterThanOrEqual(timing.wait + timing.receive);
      // Check with absolute value to make sure we are not crossing absurd values
      // can be somewhat high on CI
      expect(timing.total).toBeLessThan(100);
    });
  });

  it('timings for broken response', async () => {
    const driver = await Gatherer.setupDriver({
      wsEndpoint,
    });
    const network = new NetworkManager(driver);
    await network.start();

    server.route('/index', async (_, res) => {
      res.setHeader('content-type', 'text/html');
      await delay(10);
      res.write(`<head></head>`);
      await delay(500);
      res.end(`<body></body>`);
    });

    await driver.page
      .goto(server.PREFIX + '/index', { timeout: 100 })
      .catch(() => {});

    const netinfo = await network.stop();
    await Gatherer.stop();

    expect(netinfo.length).toBe(1);
    // responseEnd is never fired as we are not waiting for the
    // `responseFinished` event instead cutting off after TTFB
    expect(netinfo[0].timings.receive).toEqual(-1);
    expect(netinfo[0].timings.total).toBeGreaterThan(10);
    expect(netinfo[0].timings.total).toBeLessThan(500);
  });

  it("doesn't capture network info from request context", async () => {
    const driver = await Gatherer.setupDriver({
      wsEndpoint,
    });
    const network = new NetworkManager(driver);
    await network.start();

    await driver.request.get(server.TEST_PAGE);
    const netinfo = await network.stop();
    await Gatherer.stop();
    expect(netinfo.length).toBe(0);
  });

  it('do not hang on slow chunked response', async () => {
    const driver = await Gatherer.setupDriver({
      wsEndpoint,
    });
    const network = new NetworkManager(driver);
    await network.start();

    server.route('/index', async (req, res) => {
      res.writeHead(200, {
        'Content-Type': 'text/html',
      });
      res.end('');
    });
    server.route('/chunked.txt', async (req, res) => {
      res.writeHead(200, {
        'Content-Type': 'text/plain',
        'Transfer-Encoding': 'chunked',
      });
      res.write('start');
      // response is never ended
    });

    await driver.page.goto(server.PREFIX + '/index');
    await Promise.all([
      driver.page.evaluate(() => {
        // hangs forever
        const x = new XMLHttpRequest();
        x.open('GET', 'chunked.txt', true);
        x.send();
      }, [server.PREFIX + 'chunked.txt']),
      delay(1000),
    ]);
    const netinfo = await network.stop();
    await Gatherer.stop();
    expect(netinfo.length).toBe(2);
  });
});
