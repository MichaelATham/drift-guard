const BASE = 'https://api.petstore.example/v1';

async function getPet(id) {
  const res = await fetch(`${BASE}/pets/${id}`);
  return res.json();
}

// Removed from the API since the recorded baseline
async function getPhotos(id) {
  const res = await fetch(`${BASE}/pets/${id}/photos`);
  return res.json();
}

// Marked deprecated in the current spec
async function findByTags(tags) {
  const res = await fetch(`${BASE}/pets/findByTags?tags=${tags.join(',')}`);
  return res.json();
}

module.exports = { getPet, getPhotos, findByTags };
