/*
 * Copyright (C) 2024-present Puter Technologies Inc.
 *
 * This file is part of Puter.
 *
 * Puter is free software: you can redistribute it and/or modify
 * it under the terms of the GNU Affero General Public License as published
 * by the Free Software Foundation, either version 3 of the License, or
 * (at your option) any later version.
 *
 * This program is distributed in the hope that it will be useful,
 * but WITHOUT ANY WARRANTY; without even the implied warranty of
 * MERCHANTABILITY or FITNESS FOR A PARTICULAR PURPOSE.  See the
 * GNU Affero General Public License for more details.
 *
 * You should have received a copy of the GNU Affero General Public License
 * along with this program.  If not, see <https://www.gnu.org/licenses/>.
 */

import type { IConfig } from '../types.js';

/**
 * A one-message page for someone following an emailed link. Every argument is
 * markup: escape anything a user wrote.
 */
export const renderLinkPage = (
    config: Pick<IConfig, 'origin' | 'domain'>,
    {
        icon,
        title,
        msg,
        color,
        action = '',
    }: {
        icon: string;
        title: string;
        msg: string;
        color: string;
        action?: string;
    },
): string => {
    const origin = config.origin;
    const docsOrigin = config.domain ? `https://docs.${config.domain}` : '';
    return `
<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${title} — Puter</title>
<style>
  *, *::before, *::after { box-sizing: border-box; margin: 0; padding: 0; }
  body {
    font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto,
                 Helvetica, Arial, sans-serif;
    display: flex;
    flex-direction: column;
    align-items: center;
    justify-content: center;
    min-height: 100vh;
    background: #f8f9fa;
    color: #1a1a1a;
    -webkit-font-smoothing: antialiased;
  }
  .card {
    background: #fff;
    border-radius: 12px;
    box-shadow: 0 1px 3px rgba(0,0,0,.08), 0 4px 12px rgba(0,0,0,.04);
    padding: 48px 40px;
    max-width: 420px;
    width: 100%;
    margin: 24px;
    text-align: center;
  }
  .icon {
    width: 56px;
    height: 56px;
    border-radius: 50%;
    background: ${color}30;
    display: inline-flex;
    align-items: center;
    justify-content: center;
    margin-bottom: 20px;
    font-size: 26px;
    line-height: 1;
  }
  h1 {
    font-size: 20px;
    font-weight: 600;
    margin-bottom: 8px;
    color: #111;
  }
  p {
    font-size: 15px;
    line-height: 1.5;
    color: #555;
  }
  p a {
    color: #111;
    font-weight: 500;
    text-underline-offset: 2px;
  }
  form { margin-top: 24px; }
  button {
    font: inherit;
    font-size: 15px;
    font-weight: 600;
    color: #fff;
    background: #111;
    border: 0;
    border-radius: 8px;
    padding: 12px 28px;
    cursor: pointer;
  }
  .links {
    position: fixed;
    bottom: 0;
    left: 0;
    right: 0;
    padding: 16px;
    display: flex;
    justify-content: center;
    gap: 24px;
  }
  .links a {
    font-size: 13px;
    color: #888;
    text-decoration: none;
    transition: color .15s;
  }
  .links a:hover { color: #111; }
</style>
</head>
<body>
  <div class="card">
    <div class="icon">${icon}</div>
    <h1>${title}</h1>
    <p>${msg}</p>
    ${action}
  </div>
  <div class="links">
    <a href="${origin}">Home</a>
    <a href="${origin}/action/login">Log In</a>
    ${docsOrigin ? `<a href="${docsOrigin}">Docs</a>` : ''}
    <a href="${origin}/terms">Terms</a>
    <a href="${origin}/privacy">Privacy</a>
    <a href="https://github.com/HeyPuter/puter">GitHub</a>
  </div>
</body>
</html>`;
};
