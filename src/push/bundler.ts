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

import path from 'path';
import { unlink, readFile, writeFile } from 'fs/promises';
import * as esbuild from 'esbuild';
import { zipSync, strToU8 } from 'fflate';
import { commonOptions } from '../core/transform';
import { SyntheticsBundlePlugin } from './plugin';

function relativeToCwd(entry: string) {
  return path.relative(process.cwd(), entry);
}

export class Bundler {
  async bundle(absPath: string) {
    const options: esbuild.BuildOptions = {
      ...commonOptions(),
      ...{
        entryPoints: [absPath],
        bundle: true,
        write: false,
        minifyWhitespace: true,
        sourcemap: 'inline',
        external: ['@elastic/synthetics'],
        plugins: [SyntheticsBundlePlugin()],
      },
    };
    const result = await esbuild.build(options);
    if (result.errors.length > 0) {
      throw result.errors;
    }
    return result.outputFiles[0].text;
  }

  async zip(source: string, code: string, dest: string) {
    const relativePath = relativeToCwd(source);
    // Date is fixed so the file metadata is not modified everytime when
    // files are bundled. 1980-01-01 is the earliest date a ZIP entry can hold.
    const zipped = zipSync({
      [relativePath]: [
        strToU8(code),
        { level: 9, mtime: new Date(1980, 0, 1) },
      ],
    });
    await writeFile(dest, zipped);
  }

  async build(entry: string, output: string) {
    const code = await this.bundle(entry);
    await this.zip(entry, code, output);
    const content = await this.encode(output);
    await this.cleanup(output);
    return content;
  }

  async encode(outputPath: string) {
    return await readFile(outputPath, 'base64');
  }

  async cleanup(outputPath: string) {
    await unlink(outputPath);
  }
}
