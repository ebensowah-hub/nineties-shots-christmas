import assert from 'node:assert/strict';
import {
  getCloudinaryPortfolioFolder,
  getManagedCloudinaryPublicId
} from '../src/server/storageService';

const originalFolder = process.env.CLOUDINARY_PORTFOLIO_FOLDER;

try {
  delete process.env.CLOUDINARY_PORTFOLIO_FOLDER;
  assert.equal(getCloudinaryPortfolioFolder(), 'nineties-shots/portfolio', 'production default remains unchanged');

  process.env.CLOUDINARY_PORTFOLIO_FOLDER = 'nineties-shots-staging/portfolio';
  const folder = getCloudinaryPortfolioFolder();
  assert.equal(folder, 'nineties-shots-staging/portfolio');

  assert.equal(
    getManagedCloudinaryPublicId(
      'https://res.cloudinary.com/nknvjgxg/image/upload/v123/nineties-shots-staging/portfolio/photo-1.jpg',
      'nknvjgxg',
      folder
    ),
    'nineties-shots-staging/portfolio/photo-1',
    'staging original upload URL resolves to its public ID'
  );

  assert.equal(
    getManagedCloudinaryPublicId(
      'https://res.cloudinary.com/nknvjgxg/image/upload/v123/nineties-shots/portfolio/photo-1.jpg',
      'nknvjgxg',
      folder
    ),
    null,
    'staging refuses production folder assets'
  );

  assert.equal(
    getManagedCloudinaryPublicId(
      'https://res.cloudinary.com/another-cloud/image/upload/v123/nineties-shots-staging/portfolio/photo-1.jpg',
      'nknvjgxg',
      folder
    ),
    null,
    'refuses assets from a different Cloudinary cloud'
  );

  assert.equal(
    getManagedCloudinaryPublicId(
      'http://res.cloudinary.com/nknvjgxg/image/upload/v123/nineties-shots-staging/portfolio/photo-1.jpg',
      'nknvjgxg',
      folder
    ),
    null,
    'refuses non-HTTPS asset URLs'
  );

  assert.equal(
    getManagedCloudinaryPublicId(
      'https://res.cloudinary.com/nknvjgxg/image/upload/e_trim/v123/nineties-shots-staging/portfolio/photo-1.jpg',
      'nknvjgxg',
      folder
    ),
    null,
    'refuses transformed URLs rather than guessing the public ID'
  );

  assert.equal(
    getManagedCloudinaryPublicId(
      'https://res.cloudinary.com/nknvjgxg/image/upload/v123/nineties-shots-staging/portfolio-archive/photo-1.jpg',
      'nknvjgxg',
      folder
    ),
    null,
    'refuses similarly named but out-of-scope folders'
  );

  process.env.CLOUDINARY_PORTFOLIO_FOLDER = '../production';
  assert.throws(() => getCloudinaryPortfolioFolder(), /CLOUDINARY_PORTFOLIO_FOLDER/);

  process.env.CLOUDINARY_PORTFOLIO_FOLDER = '/absolute/path';
  assert.throws(() => getCloudinaryPortfolioFolder(), /CLOUDINARY_PORTFOLIO_FOLDER/);

  console.log('Cloudinary environment-isolation tests: 9 passed.');
} finally {
  if (originalFolder === undefined) delete process.env.CLOUDINARY_PORTFOLIO_FOLDER;
  else process.env.CLOUDINARY_PORTFOLIO_FOLDER = originalFolder;
}
