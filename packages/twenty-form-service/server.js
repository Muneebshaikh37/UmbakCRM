const express = require('express');
const multer = require('multer');
const fetch = require('node-fetch');
const FormData = require('form-data');
const path = require('path');
const fs = require('fs');
const rateLimit = require('express-rate-limit');
const helmet = require('helmet');
const cors = require('cors');

const app = express();
app.set('trust proxy', 1);

app.use(helmet({
  contentSecurityPolicy: {
    directives: {
      defaultSrc: ["'self'"],
      styleSrc: ["'self'", "'unsafe-inline'", "https://fonts.googleapis.com"],
      fontSrc: ["'self'", "https://fonts.gstatic.com"],
      scriptSrc: ["'self'", "'unsafe-inline'"],
      scriptSrcAttr: ["'unsafe-inline'"],
      imgSrc: ["'self'", "data:"],
    },
  },
}));

const ALLOWED_ORIGINS = (process.env.ALLOWED_ORIGINS || '').split(',').filter(Boolean);
app.use(cors({
  origin: ALLOWED_ORIGINS.length > 0 ? ALLOWED_ORIGINS : false,
  methods: ['GET', 'POST', 'PUT', 'DELETE'],
}));

const submitLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 50,
  message: { error: 'Too many submissions. Please try again later.' },
  standardHeaders: true,
  legacyHeaders: false,
});

const upload = multer({ dest: '/tmp/uploads/', limits: { fileSize: 10 * 1024 * 1024 } });

const TWENTY_API_URL = process.env.TWENTY_API_URL || 'http://twenty-server:3000/api';
const TWENTY_API_KEY = process.env.TWENTY_API_KEY;
const SIGN_INTEGRATION_URL = process.env.SIGN_INTEGRATION_URL || 'http://twenty-sign-bridge:4001';
const PORT = process.env.PORT || 4000;

const PRODUCTS_FILE = path.join(__dirname, 'products.json');
let products = JSON.parse(fs.readFileSync(PRODUCTS_FILE, 'utf8'));

function saveProducts() {
  fs.writeFileSync(PRODUCTS_FILE, JSON.stringify(products, null, 2) + '\n');
}

const ADMIN_EMAIL = process.env.ADMIN_EMAIL || 'admin@irishpayments.ie';
const ADMIN_PASSWORD = process.env.ADMIN_PASSWORD || 'admin';

const crypto = require('crypto');
const adminSessions = new Map();

const adminLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 10,
  message: { error: 'Too many login attempts. Try again later.' },
  standardHeaders: true,
  legacyHeaders: false,
});

function requireAdmin(req, res, next) {
  const token = req.headers.authorization?.replace('Bearer ', '');
  if (!token || !adminSessions.has(token)) {
    return res.status(401).json({ error: 'Authentication required' });
  }
  const session = adminSessions.get(token);
  if (Date.now() - session.created > 8 * 60 * 60 * 1000) {
    adminSessions.delete(token);
    return res.status(401).json({ error: 'Session expired' });
  }
  next();
}

const FILE_FIELDS = [
  { name: 'docId', maxCount: 1 },
  { name: 'docProofOfBank', maxCount: 1 },
  { name: 'docTradingAddress', maxCount: 1 },
  { name: 'docHomeAddress', maxCount: 1 },
  { name: 'docShopPhotos', maxCount: 5 },
  { name: 'docPaymentStatement', maxCount: 1 },
  { name: 'docMenu', maxCount: 5 },
];

const formRouter = express.Router();
formRouter.use(express.json());

const formBasePath = '/form/';
formRouter.get('/', (_req, res) => {
  const html = fs.readFileSync(path.join(__dirname, 'public', 'index.html'), 'utf8');
  res.type('html').send(html.replace('<head>', `<head>\n  <base href="${formBasePath}">`));
});
formRouter.get('/dashboard', (_req, res) => {
  const html = fs.readFileSync(path.join(__dirname, 'public', 'dashboard.html'), 'utf8');
  res.type('html').send(html.replace('<head>', `<head>\n  <base href="${formBasePath}">`));
});
formRouter.use(express.static(path.join(__dirname, 'public')));

const builderRouter = express.Router();
builderRouter.use(express.json());

const builderBasePath = '/formbuilder/';
builderRouter.get('/', (_req, res) => {
  const html = fs.readFileSync(path.join(__dirname, 'public', 'admin.html'), 'utf8');
  res.type('html').send(html.replace('<head>', `<head>\n  <base href="${builderBasePath}">`));
});
builderRouter.use(express.static(path.join(__dirname, 'public')));

builderRouter.post('/api/login', adminLimiter, (req, res) => {
  const { email, password } = req.body;
  if (email !== ADMIN_EMAIL || password !== ADMIN_PASSWORD) {
    return res.status(401).json({ error: 'Invalid email or password' });
  }
  const token = crypto.randomBytes(32).toString('hex');
  adminSessions.set(token, { email, created: Date.now() });
  res.json({ token, email });
});

formRouter.get('/health', (_req, res) => res.json({ status: 'ok' }));
builderRouter.get('/health', (_req, res) => res.json({ status: 'ok' }));

builderRouter.get('/api/admin/products', requireAdmin, (_req, res) => {
  res.json(products);
});

builderRouter.post('/api/admin/products', requireAdmin, (req, res) => {
  const product = req.body;
  if (!product.id || !product.name) {
    return res.status(400).json({ error: 'id and name required' });
  }
  if (products.find(p => p.id === product.id)) {
    return res.status(409).json({ error: 'Product ID already exists' });
  }
  product.steps = product.steps || [];
  products.push(product);
  saveProducts();
  res.json({ success: true, product });
});

builderRouter.put('/api/admin/products/:id', requireAdmin, (req, res) => {
  const index = products.findIndex(p => p.id === req.params.id);
  if (index === -1) return res.status(404).json({ error: 'Product not found' });
  products[index] = { ...products[index], ...req.body, id: req.params.id };
  saveProducts();
  res.json({ success: true, product: products[index] });
});

builderRouter.delete('/api/admin/products/:id', requireAdmin, (req, res) => {
  const index = products.findIndex(p => p.id === req.params.id);
  if (index === -1) return res.status(404).json({ error: 'Product not found' });
  products.splice(index, 1);
  saveProducts();
  res.json({ success: true });
});

formRouter.get('/api/products', (_req, res) => {
  res.json(products.map(({ id, name, description, icon, commissionRate, commissionType, steps }) => ({
    id, name, description, icon, commissionRate, commissionType,
    stepTitles: steps.map(s => s.title),
  })));
});

formRouter.get('/api/products/:id', (req, res) => {
  const product = products.find(p => p.id === req.params.id);
  if (!product) return res.status(404).json({ error: 'Product not found' });
  res.json(product);
});

formRouter.get('/api/dashboard-data', async (req, res) => {
  try {
    const { memberId } = req.query;
    if (!memberId) return res.status(400).json({ error: 'memberId required' });

    const result = await graphql(
      `query AgentCompanies($filter: CompanyFilterInput) {
        companies(filter: $filter) {
          edges {
            node {
              id name createdAt
              productType dealStatus dealValue
              commissionRate commissionAmount
              accountOwner { id name { firstName lastName } }
            }
          }
        }
      }`,
      { filter: { accountOwnerId: { eq: memberId } } }
    );

    const companies = (result.companies.edges || []).map(e => e.node);
    const totalEarned = companies
      .filter(c => c.dealStatus === 'Active')
      .reduce((sum, c) => sum + (parseFloat(c.commissionAmount) || 0), 0);
    const totalPending = companies
      .filter(c => c.dealStatus === 'Pending' || c.dealStatus === 'Signed')
      .reduce((sum, c) => sum + (parseFloat(c.commissionAmount) || 0), 0);

    res.json({ companies, totalEarned, totalPending });
  } catch (err) {
    console.error('Dashboard data error:', err.message);
    res.status(500).json({ error: 'Failed to load dashboard data' });
  }
});

formRouter.post('/api/submit', submitLimiter, upload.fields(FILE_FIELDS), async (req, res) => {
  try {
    if (!TWENTY_API_KEY) {
      return res.status(500).json({ error: 'Server not configured' });
    }

    const data = JSON.parse(req.body.formData || '{}');

    if (data.website || data.faxNumber) {
      return res.json({ success: true, companyId: 'ok', personId: 'ok' });
    }

    const productConfig = data.productId
      ? products.find(p => p.id === data.productId)
      : null;

    const companyId = await createCompany(data, productConfig);
    const personId = await createPerson(data, companyId);
    await createApplicationNote(data, companyId, productConfig);

    if (req.files) {
      const uploadedFiles = [];
      for (const [fieldName, files] of Object.entries(req.files)) {
        for (const file of files) {
          const label = fileFieldLabel(fieldName);
          const fileRef = await uploadFile(file, label);
          if (fileRef) uploadedFiles.push(fileRef);
        }
      }
      if (uploadedFiles.length > 0) {
        await updateCompanyDocuments(companyId, uploadedFiles);
      }
    }

    if (productConfig && productConfig.templateId) {
      try {
        await fetch(`${SIGN_INTEGRATION_URL}/api/send`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            template_id: productConfig.templateId,
            company_id: companyId,
          }),
        });
      } catch (signErr) {
        console.error('Contract signing trigger failed:', signErr.message);
      }
    }

    cleanupAllFiles(req.files);
    res.json({ success: true, companyId, personId });
  } catch (err) {
    cleanupAllFiles(req.files);
    console.error('Submission error:', err.message);
    res.status(500).json({ error: err.message || 'Submission failed. Please try again.' });
  }
});

function fileFieldLabel(fieldName) {
  const labels = {
    docId: 'ID Document',
    docProofOfBank: 'Proof of Bank',
    docTradingAddress: 'Proof of Trading Address',
    docHomeAddress: 'Proof of Home Address',
    docShopPhotos: 'Shop Photos',
    docPaymentStatement: 'Payment/Switcher Statement',
    docMenu: 'Menu/Items/Prices/Logo',
  };
  return labels[fieldName] || fieldName;
}

async function graphql(query, variables, endpoint = 'graphql') {
  const url = `${TWENTY_API_URL}/${endpoint}`;
  let response;
  try {
    response = await fetch(url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Authorization': `Bearer ${TWENTY_API_KEY}`,
      },
      body: JSON.stringify({ query, variables }),
    });
  } catch (fetchErr) {
    throw new Error(`GraphQL fetch failed (${url}): ${fetchErr.message}`);
  }

  const text = await response.text();
  let json;
  try {
    json = JSON.parse(text);
  } catch (_) {
    throw new Error(`GraphQL non-JSON response (${response.status}): ${text.slice(0, 200)}`);
  }

  if (json.errors && json.errors.length > 0) {
    throw new Error(`GraphQL error: ${json.errors[0].message}`);
  }
  return json.data;
}

async function createCompany(data, productConfig) {
  const input = {
    name: (data.tradingName || 'Unknown Company').trim(),
    domainName: { primaryLinkUrl: '', primaryLinkLabel: (data.ltdName || '').trim() },
    address: { addressStreet1: (data.businessAddress || '').trim() },
    croNumber: (data.croNumber || '').trim(),
    vatNumber: (data.vatNumber || '').trim(),
    industrySector: data.industrySector || '',
    industrySubcategory: data.industrySubcategory || '',
    sellerEmail: (data.sellerEmail || '').trim(),
    numberOfLocations: data.numberOfLocations || '',
    usersPerLocation: data.usersPerLocation || '',
    hardwareRequirement: data.hardwareRequirement || '',
    paymentProcessing: data.paymentProcessing || '',
    preferredOs: data.preferredOS || '',
    softwareRequirement: data.softwareRequirement || '',
    softwareLicence: data.softwareLicence || '',
    installationCost: data.installationCost || '',
  };

  if (data.accountOwnerId) {
    input.accountOwnerId = data.accountOwnerId;
  }
  if (productConfig) {
    input.productType = productConfig.name;
    input.commissionRate = productConfig.commissionRate;
    input.dealStatus = 'Pending';
  }

  const result = await graphql(
    `mutation CreateCompany($input: CompanyCreateInput!) {
      createCompany(data: $input) { id }
    }`,
    { input }
  );
  return result.createCompany.id;
}

async function createPerson(data, companyId) {
  const nameParts = (data.signatoryName || '').trim().split(/\s+/);
  const firstName = nameParts[0] || 'Unknown';
  const lastName = nameParts.slice(1).join(' ') || 'Unknown';

  try {
    const result = await graphql(
      `mutation CreatePerson($input: PersonCreateInput!) {
        createPerson(data: $input) { id }
      }`,
      {
        input: {
          name: { firstName, lastName },
          emails: { primaryEmail: (data.email || '').trim() },
          phones: {
            primaryPhoneNumber: (data.phone || '').trim(),
            primaryPhoneCountryCode: 'IE',
            primaryPhoneCallingCode: '+353',
          },
          companyId,
          jobTitle: data.jobTitle || '',
        },
      }
    );
    return result.createPerson.id;
  } catch (err) {
    if (err.message && err.message.includes('duplicate')) {
      console.warn('Person already exists, linking to new company:', data.email);
      try {
        const search = await graphql(
          `query FindPerson($email: String!) {
            people(filter: { emails: { primaryEmail: { eq: $email } } }) {
              edges { node { id } }
            }
          }`,
          { email: data.email }
        );
        const edges = search.people?.edges || [];
        if (edges.length > 0) {
          const personId = edges[0].node.id;
          await graphql(
            `mutation UpdatePerson($id: ID!, $input: PersonUpdateInput!) {
              updatePerson(id: $id, data: $input) { id }
            }`,
            { id: personId, input: { companyId } }
          );
          return personId;
        }
      } catch (linkErr) {
        console.warn('Could not link existing person:', linkErr.message);
      }
      return null;
    }
    throw err;
  }
}

async function createApplicationNote(data, companyId, productConfig) {
  const sections = [];

  if (productConfig) {
    sections.push(buildSection('Product', [
      ['Product Type', productConfig.name],
      ['Commission Rate', productConfig.commissionRate ? `${productConfig.commissionRate}%` : null],
      ['Agent', data.agentName || null],
    ]));
  }

  sections.push(buildSection('Location Contact', [
    ['Contact Name', data.locationContactName],
    ['Job Title', data.locationJobTitle],
    ['Phone', data.locationPhone],
    ['Email', data.locationEmail],
    ['Location Address', data.locationAddress],
  ]));

  sections.push(buildSection('Declaration', [
    ['Print Name', data.printName],
    ['Signature', data.signature],
    ['Date', data.signatureDate],
  ]));

  const body = sections.filter(Boolean).join('\n\n');
  const productLabel = productConfig ? productConfig.name : 'Application';
  const title = `IrishPayments ${productLabel} - ${data.tradingName || 'New Applicant'}`;

  await createNoteForCompany(companyId, title, body);
}

function buildSection(title, pairs) {
  const lines = pairs
    .filter(([, val]) => val)
    .map(([label, val]) => `- **${label}:** ${Array.isArray(val) ? val.join(', ') : val}`);
  return lines.length > 0 ? `## ${title}\n${lines.join('\n')}` : null;
}

async function createNoteForCompany(companyId, title, body) {
  const result = await graphql(
    `mutation CreateNote($input: NoteCreateInput!) {
      createNote(data: $input) { id }
    }`,
    { input: { title, bodyV2: { markdown: body } } }
  );
  const noteId = result.createNote.id;

  await graphql(
    `mutation CreateNoteTarget($input: NoteTargetCreateInput!) {
      createNoteTarget(data: $input) { id }
    }`,
    { input: { noteId, targetCompanyId: companyId } }
  );
}

const APP_DOCS_FIELD_ID = process.env.APP_DOCS_FIELD_ID || '386de559-5c01-4876-8c86-7a73c8fe7e78';

async function uploadFile(file, label) {
  const filename = `${label} - ${file.originalname}`;
  const fileSize = fs.statSync(file.path).size;

  const createResult = await graphql(
    `mutation CreateFileUpload($filename: String!, $size: Float!, $fileFolder: FileFolder!, $fieldMetadataId: String) {
      createFileUpload(filename: $filename, size: $size, fileFolder: $fileFolder, fieldMetadataId: $fieldMetadataId) {
        fileId uploadUrl contentType
      }
    }`,
    { filename, size: fileSize, fileFolder: 'FilesField', fieldMetadataId: APP_DOCS_FIELD_ID },
    'metadata'
  );

  const { fileId, uploadUrl, contentType } = createResult.createFileUpload;

  const fileStream = fs.readFileSync(file.path);
  const putResponse = await fetch(uploadUrl, {
    method: 'PUT',
    headers: {
      'Content-Type': contentType || 'application/octet-stream',
      'Authorization': `Bearer ${TWENTY_API_KEY}`,
    },
    body: fileStream,
  });

  if (!putResponse.ok) {
    console.error(`File PUT failed (${label}):`, await putResponse.text());
    return null;
  }

  await graphql(
    `mutation CompleteFileUpload($fileId: String!) {
      completeFileUpload(fileId: $fileId) { id }
    }`,
    { fileId },
    'metadata'
  );

  return { fileId, label: filename };
}

async function updateCompanyDocuments(companyId, fileRefs) {
  await graphql(
    `mutation UpdateCompany($id: ID!, $input: CompanyUpdateInput!) {
      updateCompany(id: $id, data: $input) { id }
    }`,
    { id: companyId, input: { applicationDocuments: fileRefs } }
  );
}

function cleanupAllFiles(filesMap) {
  if (!filesMap) return;
  for (const files of Object.values(filesMap)) {
    for (const file of files) {
      fs.unlink(file.path, () => {});
    }
  }
}

app.use('/form', formRouter);
app.use('/formbuilder', builderRouter);

app.get('/', (_req, res) => res.redirect('/form'));

app.listen(PORT, () => {
  console.log(`Form service running on port ${PORT}`);
  console.log(`  /form        - customer form (public)`);
  console.log(`  /formbuilder - product admin (login required)`);
});
