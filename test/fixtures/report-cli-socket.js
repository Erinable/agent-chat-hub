'use strict';
// Test-only preload: observe the actual bound socket of the normal CLI
// entrypoint through Node's listening event, independently of startup logs.
const { Server } = require('node:net');
const listen = Server.prototype.listen;
Server.prototype.listen = function (...args) {
  this.once('listening', () => process.send(this.address()));
  return listen.apply(this, args);
};
