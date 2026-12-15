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

import Module from 'module';
import { installLoaders } from '../../src/core/transform';

describe('custom loaders', () => {
  it('restores the original extension loader', () => {
    const { _extensions: extensions } = Module as typeof Module & {
      _extensions: NodeJS.RequireExtensions;
    };
    const original = extensions['.svg'];
    const revert = installLoaders({ '.svg': 'text' });
    const installed = extensions['.svg'];
    revert();
    expect(installed).toEqual(expect.any(Function));
    expect(installed).not.toBe(original);
    expect(extensions['.svg']).toBe(original);
  });

  it('rejects loaders that emit extra files or invalid extensions', () => {
    expect(() => installLoaders({ '.svg': 'file' })).toThrow(
      'Invalid bundler.loader entry'
    );
    expect(() => installLoaders({ svg: 'text' })).toThrow();
    expect(() => installLoaders({ '.journey.ts': 'text' })).toThrow();
  });

  it.each(['.ts', '.js', '.mjs', '.cjs', '.json', '.node', '.css', '.txt'])(
    'rejects the built-in extension %s',
    ext => {
      expect(() => installLoaders({ [ext]: 'text' })).toThrow(
        'You cannot override a built-in extension'
      );
    }
  );
});
