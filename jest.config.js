/* eslint-disable @typescript-eslint/no-var-requires */
const { pathsToModuleNameMapper } = require('ts-jest');
const { compilerOptions } = require('./tsconfig');

/* eslint-env node */
/** @type {import('ts-jest').JestConfigWithTsJest} */
module.exports = {
  preset: 'ts-jest',

  // Simulates browser environment for React components
  testEnvironment: 'jsdom',
  testPathIgnorePatterns: ['/node_modules/', '<rootDir>/e2e/'],

  // Runs setup scripts after Jest environment setup
  setupFilesAfterEnv: ['<rootDir>/src/setupTests.js'],

  // Defines transformations for your source files
  transform: {
    '^.+\\.(ts|tsx)$': 'ts-jest',
    '^.+\\.(js|jsx|mjs|cjs)$': 'babel-jest',
  },

  // Tells Jest explicitly which node_modules need transformation
  transformIgnorePatterns: [
    '/node_modules/(?!(axios|@testing-library|@uppy|nanoid|preact|exifr|p-queue|p-timeout|companion-client|p-retry|retry|is-network-error|react-icons|pretty-bytes|aria-query|dom-accessibility-api|react-redux|uuid)/)',
  ],

  // File extensions Jest recognizes during module resolution
  moduleFileExtensions: ['ts', 'tsx', 'js', 'jsx', 'json', 'mjs', 'cjs'],

  // Allows importing CSS/SCSS files into Jest tests
  moduleNameMapper: {
    '\\.(css|scss)$': 'identity-obj-proxy',
    '\\.(png|jpe?g|gif|svg)$': '<rootDir>/src/shared/utils/mocks/file.mock.js',
    '^react-icons/(.*)': 'identity-obj-proxy',
    '\\.mdx$': '<rootDir>/src/shared/utils/mocks/mdx.mock.js',
    ...pathsToModuleNameMapper(compilerOptions.paths || {}, { prefix: '<rootDir>/src/' }),
  },

  // Treat `.ts` and `.tsx` explicitly as ES Modules
  extensionsToTreatAsEsm: ['.ts', '.tsx'],
};
