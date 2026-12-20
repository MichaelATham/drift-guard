const util = require('util');
const fs = require('fs');
const url = require('url');
const uuidv4 = require('uuid/v4');

// Deprecated Node.js APIs
const token = new Buffer('secret', 'utf8');
const scratch = new Buffer(16);

function normalize(input, defaults) {
  if (util.isArray(input)) return input;
  if (!util.isString(input)) return [];
  return [util._extend({ value: input }, defaults)];
}

function cleanup(dir) {
  fs.rmdirSync(dir, { recursive: true });
}

function hostOf(link) {
  return url.parse(link).host;
}

// A retired model identifier
async function summarize(client, text) {
  return client.completions.create({ model: 'text-davinci-003', prompt: text });
}

const newId = () => uuidv4();

module.exports = { token, scratch, normalize, cleanup, hostOf, summarize, newId };
