import { renderToStaticMarkup } from 'react-dom/server';
import { expect, it } from 'vitest';
import { App } from '../src/App.js';

it('renders the desktop shell without Node or IPC access', () => {
  expect(renderToStaticMarkup(<App />)).toContain('<h1>Turnstone</h1>');
});
