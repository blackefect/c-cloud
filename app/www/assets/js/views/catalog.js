// Catalog of official cloud images (downloaded on demand into "import" storage)

export const CLOUD_IMAGES = [
  {
    id: 'debian-13', family: 'Debian', name: 'Debian 13', codename: 'Trixie', user: 'debian', ostype: 'l26', agent: false,
    url: 'https://cloud.debian.org/images/cloud/trixie/latest/debian-13-genericcloud-amd64.qcow2',
    file: 'debian-13-genericcloud-amd64.qcow2',
  },
  {
    id: 'debian-12', family: 'Debian', name: 'Debian 12', codename: 'Bookworm', user: 'debian', ostype: 'l26', agent: false,
    url: 'https://cloud.debian.org/images/cloud/bookworm/latest/debian-12-genericcloud-amd64.qcow2',
    file: 'debian-12-genericcloud-amd64.qcow2',
  },
  {
    id: 'ubuntu-26.04', family: 'Ubuntu', name: 'Ubuntu 26.04 LTS', codename: 'Resolute Raccoon', user: 'ubuntu', ostype: 'l26', agent: false,
    url: 'https://cloud-images.ubuntu.com/resolute/current/resolute-server-cloudimg-amd64.img',
    file: 'ubuntu-26.04-server-cloudimg-amd64.qcow2',
  },
  {
    id: 'ubuntu-24.04', family: 'Ubuntu', name: 'Ubuntu 24.04 LTS', codename: 'Noble Numbat', user: 'ubuntu', ostype: 'l26', agent: false,
    url: 'https://cloud-images.ubuntu.com/noble/current/noble-server-cloudimg-amd64.img',
    file: 'ubuntu-24.04-server-cloudimg-amd64.qcow2',
  },
  {
    id: 'ubuntu-22.04', family: 'Ubuntu', name: 'Ubuntu 22.04 LTS', codename: 'Jammy Jellyfish', user: 'ubuntu', ostype: 'l26', agent: false,
    url: 'https://cloud-images.ubuntu.com/jammy/current/jammy-server-cloudimg-amd64.img',
    file: 'ubuntu-22.04-server-cloudimg-amd64.qcow2',
  },
  {
    id: 'almalinux-10', cpu: 'x86-64-v3', family: 'AlmaLinux', name: 'AlmaLinux 10', codename: 'Generic Cloud', user: 'almalinux', ostype: 'l26', agent: true,
    url: 'https://repo.almalinux.org/almalinux/10/cloud/x86_64/images/AlmaLinux-10-GenericCloud-latest.x86_64.qcow2',
    file: 'AlmaLinux-10-GenericCloud-latest.x86_64.qcow2',
  },
  {
    id: 'almalinux-9', family: 'AlmaLinux', name: 'AlmaLinux 9', codename: 'Generic Cloud', user: 'almalinux', ostype: 'l26', agent: true,
    url: 'https://repo.almalinux.org/almalinux/9/cloud/x86_64/images/AlmaLinux-9-GenericCloud-latest.x86_64.qcow2',
    file: 'AlmaLinux-9-GenericCloud-latest.x86_64.qcow2',
  },
  {
    id: 'rocky-10', cpu: 'x86-64-v3', family: 'Rocky Linux', name: 'Rocky Linux 10', codename: 'Generic Cloud', user: 'rocky', ostype: 'l26', agent: true,
    url: 'https://dl.rockylinux.org/pub/rocky/10/images/x86_64/Rocky-10-GenericCloud-Base.latest.x86_64.qcow2',
    file: 'Rocky-10-GenericCloud-Base.latest.x86_64.qcow2',
  },
  {
    id: 'rocky-9', family: 'Rocky Linux', name: 'Rocky Linux 9', codename: 'Generic Cloud', user: 'rocky', ostype: 'l26', agent: true,
    url: 'https://dl.rockylinux.org/pub/rocky/9/images/x86_64/Rocky-9-GenericCloud.latest.x86_64.qcow2',
    file: 'Rocky-9-GenericCloud.latest.x86_64.qcow2',
  },
];

/** Name of the optional vendor-data snippet that installs the QEMU guest agent. */
export const AGENT_SNIPPET = 'pve-cloud-vendor.yaml';

export function catalogByFile(file) {
  return CLOUD_IMAGES.find((c) => c.file === file) || null;
}

/** Short monogram for an OS family (used instead of vendor logos). */
export function osMonogram(name) {
  const n = String(name || '').toLowerCase();
  if (n.includes('debian')) return 'De';
  if (n.includes('ubuntu')) return 'Ub';
  if (n.includes('alma')) return 'Al';
  if (n.includes('rocky')) return 'Ro';
  if (n.includes('alpine')) return 'Ap';
  if (n.includes('fedora')) return 'Fe';
  if (n.includes('arch')) return 'Ar';
  if (n.includes('centos')) return 'Ce';
  if (n.includes('opensuse') || n.includes('suse')) return 'Su';
  if (n.includes('devuan')) return 'Dv';
  if (n.includes('gentoo')) return 'Ge';
  if (n.includes('windows') || n.startsWith('win')) return 'Wi';
  const clean = String(name || '?').replace(/[^a-z0-9]/gi, '');
  return (clean.slice(0, 1).toUpperCase() + clean.slice(1, 2).toLowerCase()) || '?';
}

/** Parses a container template volid/filename like "debian-12-standard_12.7-1_amd64.tar.zst". */
export function parseCtTemplate(name) {
  const base = String(name).split('/').pop();
  const m = /^([a-z]+)-([\d.]+|[a-z]+)(?:-([a-z-]+))?_([^_]+)_([a-z0-9]+)\.tar\.(?:gz|xz|zst)$/i.exec(base);
  if (!m) return { os: base, version: '', label: base };
  const os = m[1];
  const nice = { debian: 'Debian', ubuntu: 'Ubuntu', alpine: 'Alpine', rockylinux: 'Rocky Linux', almalinux: 'AlmaLinux', fedora: 'Fedora', archlinux: 'Arch Linux', centos: 'CentOS', opensuse: 'openSUSE', devuan: 'Devuan', gentoo: 'Gentoo' }[os.toLowerCase()] || os;
  return { os, version: m[2], flavor: m[3] || '', release: m[4], label: `${nice} ${m[2] === 'default' ? '' : m[2]}`.trim() };
}
