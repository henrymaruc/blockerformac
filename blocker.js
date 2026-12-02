// Blocker for Chrome (macOS)
//
// Mac port of the Windows "Blocker for Chrome" (Blocker.exe). Runs with the
// JavaScript for Automation engine that ships with macOS (osascript), so no
// extra software is needed.
//
// What it does:
//  - Blocks websites and turns off / uninstalls Chrome extensions for ALL
//    Chrome profiles by writing Chrome's admin policies to
//    /Library/Managed Preferences/com.google.Chrome.plist
//    (the Mac equivalent of HKLM\SOFTWARE\Policies\Google\Chrome on Windows).
//  - Gives single profiles their own blocks through the "Blocker helper"
//    extension, loaded unpacked from an admin-only folder:
//    /Library/Application Support/Blocker/profiles/<user>/<profile>
//
// Command line (must be run as root, e.g. with sudo), same flags as Blocker.exe:
//   "Blocker for Chrome.app/Contents/MacOS/Blocker" --block-site example.com
//   ... --unblock-site | --turn-off-extension | --block-extension |
//       --uninstall-extension | --allow-extension | --unblock-extension <id or link>
//   ... --block-all-extensions on|off
//   ... --profile "<user>\<profile folder>" --block-site|--unblock-site|
//       --turn-off-extension|--uninstall-extension|--allow-extension <value>

'use strict';

// ---------------------------------------------------------------- constants

var HELPER_ID = 'jihgdefggomaodhbdbbdabepnpaelimo';
var APP_TITLE = 'Blocker for Chrome';
var DATA_DIR = '/Library/Application Support/Blocker';
var STATE_PATH = DATA_DIR + '/blocked.txt';
var PROFILES_ROOT = DATA_DIR + '/profiles';
var MANAGED_PREFS_DIR = '/Library/Managed Preferences';
var POLICY_PATH = MANAGED_PREFS_DIR + '/com.google.Chrome.plist';
var POLICY_BACKUP = DATA_DIR + '/com.google.Chrome.plist';
var DAEMON_LABEL = 'com.blocker.chrome-policy';
var DAEMON_PATH = '/Library/LaunchDaemons/' + DAEMON_LABEL + '.plist';
var USERS_ROOT = '/Users';
var CHROME_DATA = 'Library/Application Support/Google/Chrome';
var HELPER_FILES = ['manifest.json', 'background.js', 'confirm.html', 'confirm.js'];

// ------------------------------------------------------- pure logic (Core)

var DomainUtil = (function () {
  var VALID_HOST = /^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z][a-z0-9-]{0,62}$/;
  // No look-behind: older macOS JavaScript engines don't support it.
  var EXT_ID = /(?:^|[^a-z0-9])([a-p]{32})(?![a-z0-9])/;

  function punycode(label) {
    var base = 36, tMin = 1, tMax = 26, skew = 38, damp = 700;
    var cps = Array.from(label).map(function (c) { return c.codePointAt(0); });
    var out = cps.filter(function (c) { return c < 128; })
      .map(function (c) { return String.fromCharCode(c); }).join('');
    var b = out.length, h = b;
    if (b > 0) out += '-';
    var n = 128, delta = 0, bias = 72;
    function adapt(d, numPoints, first) {
      d = first ? Math.floor(d / damp) : d >> 1;
      d += Math.floor(d / numPoints);
      var k = 0;
      while (d > ((base - tMin) * tMax) >> 1) { d = Math.floor(d / (base - tMin)); k += base; }
      return k + Math.floor((base - tMin + 1) * d / (d + skew));
    }
    function digit(d) { return String.fromCharCode(d + 22 + (d < 26 ? 75 : 0)); }
    while (h < cps.length) {
      var m = Infinity;
      cps.forEach(function (c) { if (c >= n && c < m) m = c; });
      delta += (m - n) * (h + 1);
      n = m;
      for (var i = 0; i < cps.length; i++) {
        var c = cps[i];
        if (c < n) delta++;
        if (c === n) {
          var q = delta;
          for (var k = base; ; k += base) {
            var t = k <= bias ? tMin : (k >= bias + tMax ? tMax : k - bias);
            if (q < t) break;
            out += digit(t + (q - t) % (base - t));
            q = Math.floor((q - t) / (base - t));
          }
          out += digit(q);
          bias = adapt(delta, h + 1, h === b);
          delta = 0;
          h++;
        }
      }
      delta++;
      n++;
    }
    return out;
  }

  function toAscii(host) {
    return host.split('.').map(function (label) {
      return /^[\x00-\x7f]*$/.test(label) ? label : 'xn--' + punycode(label);
    }).join('.');
  }

  // "https://www.YouTube.com/watch?v=1" -> "youtube.com"; null if not a website.
  function normalize(input) {
    if (input == null) return null;
    var text = String(input).trim();
    if (!text) return null;
    if (!/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(text)) text = 'http://' + text;
    var rest = text.replace(/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//, '');
    var host = rest.split(/[\/?#\\]/)[0];
    var at = host.lastIndexOf('@');
    if (at >= 0) host = host.slice(at + 1);
    if (host.charAt(0) === '[') return null; // IPv6 address
    host = host.replace(/:\d*$/, '');
    if (!host || /\s/.test(host)) return null;
    try { host = host.normalize('NFC'); } catch (e) { /* ignore */ }
    host = host.toLowerCase().replace(/[\u3002\uff0e\uff61]/g, '.');
    var ascii;
    try { ascii = toAscii(host); } catch (e) { return null; }
    ascii = ascii.toLowerCase().replace(/\.+$/, '');
    if (ascii.indexOf('www.') === 0) ascii = ascii.slice(4);
    return VALID_HOST.test(ascii) ? ascii : null;
  }

  function extractExtensionId(input) {
    if (input == null) return null;
    var m = EXT_ID.exec(String(input).trim().toLowerCase());
    return m ? m[1] : null;
  }

  function isExtensionId(s) {
    return typeof s === 'string' && /^[a-p]{32}$/.test(s);
  }

  return { normalize: normalize, extractExtensionId: extractExtensionId, isExtensionId: isExtensionId };
})();

function ordinalSort(arr) {
  return arr.slice().sort(function (a, b) { return a < b ? -1 : a > b ? 1 : 0; });
}

function ProfileRules() {
  this.sites = {};     // set: domain -> true
  this.turnOff = {};   // id -> name
  this.uninstall = {}; // id -> name
}
ProfileRules.prototype.isEmpty = function () {
  return !Object.keys(this.sites).length && !Object.keys(this.turnOff).length &&
    !Object.keys(this.uninstall).length;
};
ProfileRules.prototype.toHelperJson = function () {
  return JSON.stringify({
    sites: ordinalSort(Object.keys(this.sites)),
    turnOff: ordinalSort(Object.keys(this.turnOff)),
    uninstall: ordinalSort(Object.keys(this.uninstall))
  });
};

function BlockState() {
  this.profiles = {};   // "user\folder" -> ProfileRules
  this.sites = {};      // set
  this.extensions = {}; // turned off everywhere: id -> name
  this.removed = {};    // uninstalled everywhere: id -> name
  this.blockAllExtensions = false;
}
BlockState.prototype.forProfile = function (key) {
  if (!this.profiles[key]) this.profiles[key] = new ProfileRules();
  return this.profiles[key];
};
BlockState.prototype.profileRules = function (key) {
  return this.profiles[key] || new ProfileRules();
};
BlockState.parse = function (text) {
  var st = new BlockState();
  String(text || '').replace(/\r\n/g, '\n').split('\n').forEach(function (raw) {
    var line = raw.trim();
    if (!line || line.charAt(0) === '#') return;
    if (line.indexOf('\t') > 0) {
      var p = line.split('\t');
      if (p.length < 3 || !p[1]) return;
      if (p[0] === 'psite') {
        var d = DomainUtil.normalize(p[2]);
        if (d) st.forProfile(p[1]).sites[d] = true;
      } else if ((p[0] === 'poff' || p[0] === 'premove') && DomainUtil.isExtensionId(p[2])) {
        var name = p.length > 3 ? p[3] : p[2];
        if (p[0] === 'poff') st.forProfile(p[1]).turnOff[p[2]] = name;
        else st.forProfile(p[1]).uninstall[p[2]] = name;
      }
      return;
    }
    var parts = line.split(/ +/);
    var head = parts[0], arg = parts[1];
    var rest = parts.length > 2 ? line.replace(/^\S+ +\S+ +/, '') : arg;
    if (head === 'site' && arg) {
      var dom = DomainUtil.normalize(arg);
      if (dom) st.sites[dom] = true;
    } else if (head === 'ext' && DomainUtil.isExtensionId(arg)) {
      st.extensions[arg] = rest;
    } else if (head === 'remove' && DomainUtil.isExtensionId(arg)) {
      st.removed[arg] = rest;
    } else if (head === 'allext') {
      st.blockAllExtensions = true;
    }
  });
  return st;
};
BlockState.prototype.serialize = function () {
  var self = this;
  var flat = function (v) { return String(v).replace(/[\t\r\n]/g, ' '); };
  var out = '# Blocker settings. Use the Blocker for Chrome app to change these.\n';
  ordinalSort(Object.keys(this.sites)).forEach(function (s) { out += 'site ' + s + '\n'; });
  ordinalSort(Object.keys(this.extensions)).forEach(function (id) {
    out += 'ext ' + id + ' ' + flat(self.extensions[id]) + '\n';
  });
  ordinalSort(Object.keys(this.removed)).forEach(function (id) {
    out += 'remove ' + id + ' ' + flat(self.removed[id]) + '\n';
  });
  if (this.blockAllExtensions) out += 'allext\n';
  ordinalSort(Object.keys(this.profiles)).forEach(function (key) {
    var r = self.profiles[key];
    if (r.isEmpty()) return;
    ordinalSort(Object.keys(r.sites)).forEach(function (s) { out += 'psite\t' + key + '\t' + s + '\n'; });
    ordinalSort(Object.keys(r.turnOff)).forEach(function (id) {
      out += 'poff\t' + key + '\t' + id + '\t' + flat(r.turnOff[id]) + '\n';
    });
    ordinalSort(Object.keys(r.uninstall)).forEach(function (id) {
      out += 'premove\t' + key + '\t' + id + '\t' + flat(r.uninstall[id]) + '\n';
    });
  });
  return out;
};
BlockState.prototype.clone = function () { return BlockState.parse(this.serialize()); };
BlockState.prototype.urlBlocklist = function () { return ordinalSort(Object.keys(this.sites)); };
BlockState.prototype.removedIds = function () { return ordinalSort(Object.keys(this.removed)); };
BlockState.prototype.extensionBlocklist = function () {
  var list = ordinalSort(Object.keys(this.extensions));
  if (this.blockAllExtensions) list.unshift('*');
  return list;
};
BlockState.prototype.turnOff = function (id, name) { delete this.removed[id]; this.extensions[id] = name; };
BlockState.prototype.uninstall = function (id, name) { delete this.extensions[id]; this.removed[id] = name; };
BlockState.prototype.allow = function (id) { delete this.extensions[id]; delete this.removed[id]; };

// Keep entries someone else put in a policy list; replace only the ones we manage.
function mergePolicyList(existing, previouslyManaged, desired) {
  var lc = function (s) { return String(s).toLowerCase(); };
  var prev = {}, want = {}, seen = {}, out = [];
  previouslyManaged.forEach(function (s) { prev[lc(s)] = true; });
  var wanted = [];
  desired.forEach(function (s) { if (!want[lc(s)]) { want[lc(s)] = true; wanted.push(s); } });
  (existing || []).forEach(function (s) {
    if (typeof s !== 'string' || !s.trim()) return;
    if (prev[lc(s)] && !want[lc(s)]) return;
    if (seen[lc(s)]) return;
    seen[lc(s)] = true;
    out.push(s);
  });
  wanted.forEach(function (s) { if (!seen[lc(s)]) { seen[lc(s)] = true; out.push(s); } });
  return out;
}

// ExtensionSettings: mark our removed IDs {installation_mode: "removed"}, keep everything else.
function mergeExtensionSettings(existing, previouslyManaged, removeIds) {
  var dict = {};
  if (existing != null) {
    if (typeof existing !== 'object' || Array.isArray(existing)) {
      throw new Error('ExtensionSettings is not a dictionary');
    }
    dict = JSON.parse(JSON.stringify(existing));
  }
  var remove = {};
  removeIds.forEach(function (id) { remove[id] = true; });
  previouslyManaged.forEach(function (id) {
    if (remove[id]) return;
    var e = dict[id];
    if (e && typeof e === 'object' && e.installation_mode === 'removed') {
      delete e.installation_mode;
      if (!Object.keys(e).length) delete dict[id];
    }
  });
  Object.keys(remove).forEach(function (id) {
    var e = dict[id];
    if (!e || typeof e !== 'object' || Array.isArray(e)) e = dict[id] = {};
    e.installation_mode = 'removed';
  });
  return Object.keys(dict).length ? dict : null;
}

// Build the new Chrome policy dictionary from the existing one (may hold other policies).
function buildPolicy(existing, before, now) {
  var policy = JSON.parse(JSON.stringify(existing || {}));
  function setList(key, prevList, wantList) {
    var cur = Array.isArray(policy[key]) ? policy[key] : [];
    if (!(key in policy) && !wantList.length) return;
    var merged = mergePolicyList(cur, prevList, wantList);
    if (merged.length) policy[key] = merged; else delete policy[key];
  }
  setList('URLBlocklist', before.urlBlocklist(), now.urlBlocklist());
  setList('ExtensionInstallBlocklist', before.extensionBlocklist(), now.extensionBlocklist());
  setList('ExtensionInstallAllowlist',
    before.blockAllExtensions ? [HELPER_ID] : [], now.blockAllExtensions ? [HELPER_ID] : []);
  if ('ExtensionSettings' in policy || now.removedIds().length) {
    var es = mergeExtensionSettings(policy.ExtensionSettings, before.removedIds(), now.removedIds());
    if (es) policy.ExtensionSettings = es; else delete policy.ExtensionSettings;
  }
  return policy;
}

function canonicalJson(v) {
  if (Array.isArray(v)) return '[' + v.map(canonicalJson).join(',') + ']';
  if (v && typeof v === 'object') {
    return '{' + ordinalSort(Object.keys(v)).map(function (k) {
      return JSON.stringify(k) + ':' + canonicalJson(v[k]);
    }).join(',') + '}';
  }
  return JSON.stringify(v);
}

var ExtensionMatcher = (function () {
  var LETTER_OR_DIGIT;
  try { LETTER_OR_DIGIT = new RegExp('[\\p{L}\\p{N}]', 'u'); } catch (e) { LETTER_OR_DIGIT = /[a-z0-9]/i; }
  function simplify(s) {
    return Array.from(String(s || '')).filter(function (c) { return LETTER_OR_DIGIT.test(c); })
      .join('').toLowerCase();
  }
  // installed: [{id, name}] -> {ids: [...], ambiguous: [names]}
  function find(input, installed) {
    var result = { ids: [], ambiguous: [] };
    var text = String(input || '').trim();
    if (!text) return result;
    var id = DomainUtil.extractExtensionId(text);
    if (id) { result.ids.push(id); return result; }
    var seen = {}, list = [];
    installed.forEach(function (x) { if (!seen[x.id]) { seen[x.id] = true; list.push(x); } });
    var q = simplify(text);
    if (!q) return result;
    var exact = list.filter(function (x) { return simplify(x.name) === q; });
    if (exact.length === 1) { result.ids.push(exact[0].id); return result; }
    if (exact.length > 1) { result.ambiguous = exact.map(function (x) { return x.name; }); return result; }
    var partial = list.filter(function (x) { return simplify(x.name).indexOf(q) >= 0; });
    if (partial.length === 1) result.ids.push(partial[0].id);
    else if (partial.length > 1) result.ambiguous = partial.map(function (x) { return x.name; }).sort();
    return result;
  }
  return { find: find };
})();

function safeName(name) {
  name = String(name).replace(/[\/:\x00]/g, '_');
  return name.trim() ? name : '_';
}
function helperFolderFor(profileKey) {
  return PROFILES_ROOT + '/' + profileKey.split('\\').map(safeName).join('/');
}
function versionKey(folder) {
  return folder.split(/[._]/).map(function (p) {
    return /^\d+$/.test(p) ? ('0000000000' + p).slice(-10) : p;
  }).join('.');
}
function shq(s) { return "'" + String(s).replace(/'/g, "'\\''") + "'"; }

// ------------------------------------------------------ macOS integration

var Sys = (function () {
  var fm, app;
  function init() {
    ObjC.import('Foundation');
    ObjC.import('stdlib');
    fm = $.NSFileManager.defaultManager;
    app = Application.currentApplication();
    app.includeStandardAdditions = true;
  }
  function exists(p) { return fm.fileExistsAtPath(p); }
  function isDir(p) {
    var r = Ref();
    return fm.fileExistsAtPathIsDirectory(p, r) && !!r[0];
  }
  function listDirs(p) {
    try {
      var arr = ObjC.deepUnwrap(fm.contentsOfDirectoryAtPathError(p, $()));
      if (!Array.isArray(arr)) return [];
      return arr.filter(function (n) { return n.charAt(0) !== '.' && isDir(p + '/' + n); })
        .map(function (n) { return p + '/' + n; });
    } catch (e) { return []; }
  }
  function readText(p) {
    try {
      var s = $.NSString.stringWithContentsOfFileEncodingError(p, $.NSUTF8StringEncoding, $());
      return (s && !s.isNil()) ? s.js : null;
    } catch (e) { return null; }
  }
  function readJson(p) {
    var t = readText(p);
    if (t == null) return null;
    try {
      var v = JSON.parse(t.replace(/^\uFEFF/, ''));
      return v && typeof v === 'object' && !Array.isArray(v) ? v : null;
    } catch (e) { return null; }
  }
  function writeText(p, text) {
    if (!$(text).writeToFileAtomicallyEncodingError(p, true, $.NSUTF8StringEncoding, $())) {
      throw new Error("Couldn't write " + p);
    }
  }
  function mkdirs(p) { fm.createDirectoryAtPathWithIntermediateDirectoriesAttributesError(p, true, $(), $()); }
  function remove(p) { fm.removeItemAtPathError(p, $()); }
  function env(name) {
    var v = $.NSProcessInfo.processInfo.environment.objectForKey(name);
    return (v && !v.isNil()) ? v.js : null;
  }
  function sh(cmd, admin) {
    var opts = { alteringLineEndings: false };
    if (admin && !isRoot()) {
      opts.administratorPrivileges = true;
      opts.withPrompt = 'Blocker for Chrome needs an administrator password to change Chrome\'s settings.';
    }
    return app.doShellScript(cmd, opts);
  }
  var rootCache = null;
  function isRoot() {
    if (rootCache === null) rootCache = String(app.doShellScript('/usr/bin/id -u')).trim() === '0';
    return rootCache;
  }
  function userName() { return $.NSUserName().js; }
  function tempDir() { return $.NSTemporaryDirectory().js.replace(/\/$/, ''); }
  function exit(code) { $.exit(code); }
  return {
    init: init, exists: exists, isDir: isDir, listDirs: listDirs, readText: readText, readJson: readJson,
    writeText: writeText, mkdirs: mkdirs, remove: remove, env: env, sh: sh, isRoot: isRoot,
    userName: userName, tempDir: tempDir, exit: exit, app: function () { return app; }
  };
})();

// ---- Chrome profiles & installed extensions (ExtensionScanner)

var Scanner = {
  profileNames: function (userDataDir) {
    var names = {};
    var ls = Sys.readJson(userDataDir + '/Local State');
    var cache = ls && ls.profile && ls.profile.info_cache;
    if (!cache || typeof cache !== 'object') return names;
    Object.keys(cache).forEach(function (folder) {
      var d = cache[folder];
      if (!d || typeof d !== 'object') return;
      var name = typeof d.name === 'string' && d.name.trim() ? d.name : folder;
      var user = typeof d.user_name === 'string' && d.user_name.trim() ? d.user_name : '';
      names[folder] = user ? name + ' (' + user + ')' : name;
    });
    return names;
  },

  listProfiles: function () {
    var out = [];
    Sys.listDirs(USERS_ROOT).forEach(function (home) {
      var user = home.split('/').pop();
      var dataDir = home + '/' + CHROME_DATA;
      if (!Sys.isDir(dataDir)) return;
      var names = Scanner.profileNames(dataDir);
      Sys.listDirs(dataDir).forEach(function (dir) {
        var folder = dir.split('/').pop();
        var looksLikeProfile = (folder === 'Default' || folder.indexOf('Profile ') === 0) &&
          Sys.exists(dir + '/Preferences');
        if (!(folder in names) && !looksLikeProfile) return;
        out.push({ user: user, folder: folder, name: names[folder] || folder, dir: dir, key: user + '\\' + folder });
      });
    });
    return out.sort(function (a, b) {
      var u = a.user.toLowerCase().localeCompare(b.user.toLowerCase());
      if (u) return u;
      var fa = a.folder === 'Default' ? '' : a.folder.toLowerCase();
      var fb = b.folder === 'Default' ? '' : b.folder.toLowerCase();
      return fa < fb ? -1 : fa > fb ? 1 : 0;
    });
  },

  localize: function (value, extDir, defaultLocale) {
    if (typeof value !== 'string' || value.indexOf('__MSG_') !== 0 || value.slice(-2) !== '__') return value;
    var key = value.slice(6, -2).toLowerCase();
    var locales = [];
    if (defaultLocale) locales.push(defaultLocale);
    locales.push('en', 'en_US');
    Sys.listDirs(extDir + '/_locales').forEach(function (d) { locales.push(d.split('/').pop()); });
    var seen = {};
    for (var i = 0; i < locales.length; i++) {
      if (seen[locales[i]]) continue;
      seen[locales[i]] = true;
      var msgs = Sys.readJson(extDir + '/_locales/' + locales[i] + '/messages.json');
      if (!msgs) continue;
      for (var k in msgs) {
        if (k.toLowerCase() === key && msgs[k] && typeof msgs[k].message === 'string' && msgs[k].message.trim()) {
          return msgs[k].message;
        }
      }
    }
    return null;
  },

  readExtension: function (idDir) {
    var versions = Sys.listDirs(idDir).filter(function (d) { return Sys.exists(d + '/manifest.json'); })
      .sort(function (a, b) {
        var ka = versionKey(a.split('/').pop()), kb = versionKey(b.split('/').pop());
        return ka < kb ? 1 : ka > kb ? -1 : 0;
      });
    if (!versions.length) return null;
    var m = Sys.readJson(versions[0] + '/manifest.json');
    if (!m) return null;
    var id = idDir.split('/').pop();
    var name = Scanner.localize(typeof m.name === 'string' ? m.name : id, versions[0], m.default_locale);
    if (!name || !String(name).trim()) name = id;
    return { name: String(name).trim(), version: typeof m.version === 'string' ? m.version : '' };
  },

  scanExtensions: function (profiles) {
    var out = [];
    profiles.forEach(function (p) {
      Sys.listDirs(p.dir + '/Extensions').forEach(function (idDir) {
        var id = idDir.split('/').pop();
        if (!DomainUtil.isExtensionId(id) || id === HELPER_ID) return;
        var ext = Scanner.readExtension(idDir);
        if (!ext) return;
        out.push({ id: id, name: ext.name, version: ext.version, profile: p.folder,
          profileName: p.name, user: p.user });
      });
    });
    return out;
  },

  profileHasExtension: function (profileDir, id) {
    return ['Secure Preferences', 'Preferences'].some(function (f) {
      var t = Sys.readText(profileDir + '/' + f);
      return t != null && t.indexOf('"' + id + '"') >= 0;
    });
  }
};

// ---- Applying changes (SystemApplier + HelperInstaller)

function loadState() {
  var t = Sys.readText(STATE_PATH);
  try { return t == null ? new BlockState() : BlockState.parse(t); } catch (e) { return new BlockState(); }
}

function existingHelperKeys() {
  var keys = [];
  Sys.listDirs(PROFILES_ROOT).forEach(function (userDir) {
    Sys.listDirs(userDir).forEach(function (dir) {
      if (Sys.exists(dir + '/manifest.json')) keys.push(userDir.split('/').pop() + '\\' + dir.split('/').pop());
    });
  });
  return keys;
}

function readCurrentPolicy() {
  if (!Sys.exists(POLICY_PATH)) return {};
  var json = Sys.sh('/usr/bin/plutil -convert json -o - ' + shq(POLICY_PATH));
  var v = JSON.parse(json);
  if (!v || typeof v !== 'object' || Array.isArray(v)) throw new Error('unexpected format');
  return v;
}

var DAEMON_PLIST =
  '<?xml version="1.0" encoding="UTF-8"?>\n' +
  '<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">\n' +
  '<plist version="1.0">\n<dict>\n' +
  '  <key>Label</key><string>' + DAEMON_LABEL + '</string>\n' +
  '  <key>ProgramArguments</key>\n  <array>\n    <string>/bin/sh</string>\n    <string>-c</string>\n' +
  '    <string>if [ -f "' + POLICY_BACKUP + '" ] &amp;&amp; [ ! -f "' + POLICY_PATH + '" ]; then ' +
  'mkdir -p "' + MANAGED_PREFS_DIR + '" &amp;&amp; cp "' + POLICY_BACKUP + '" "' + POLICY_PATH + '"; fi; exit 0</string>\n' +
  '  </array>\n' +
  '  <key>RunAtLoad</key><true/>\n  <key>StartInterval</key><integer>300</integer>\n' +
  '</dict>\n</plist>\n';

// Returns a list of problems (empty = success).
function applyState(before, now, extraHelperKeys) {
  var problems = [];
  var stage = Sys.tempDir() + '/blocker-stage-' + Date.now() + '-' + Math.floor(Math.random() * 1e9);
  try {
    Sys.mkdirs(stage);
    Sys.writeText(stage + '/blocked.txt', now.serialize());

    // Chrome policy (all profiles)
    var policyAction = 'none';
    try {
      var current = readCurrentPolicy();
      var next = buildPolicy(current, before, now);
      if (canonicalJson(next) !== canonicalJson(current)) {
        if (Object.keys(next).length) {
          Sys.writeText(stage + '/policy.json', JSON.stringify(next));
          policyAction = 'write';
        } else {
          policyAction = 'remove';
        }
      }
      Sys.writeText(stage + '/daemon.plist', DAEMON_PLIST);
    } catch (e) {
      problems.push("Couldn't update Chrome's policies (" + POLICY_PATH + '): ' + e.message);
    }

    // Per-profile helper folders
    var keys = {};
    Object.keys(now.profiles).forEach(function (k) { if (!now.profiles[k].isEmpty()) keys[k] = true; });
    (extraHelperKeys || []).forEach(function (k) { keys[k] = true; });
    existingHelperKeys().forEach(function (k) { keys[k] = true; });
    var resDir = resourcesDir();
    Object.keys(keys).forEach(function (k) {
      var rel = helperFolderFor(k).slice(PROFILES_ROOT.length);
      var dir = stage + '/profiles' + rel;
      Sys.mkdirs(dir);
      HELPER_FILES.forEach(function (f) {
        var t = Sys.readText(resDir + '/helper/' + f);
        if (t == null) throw new Error('Missing built-in helper file ' + f);
        Sys.writeText(dir + '/' + f, t);
      });
      Sys.writeText(dir + '/config.json', now.profileRules(k).toHelperJson());
    });

    var script = [
      'set -e',
      'S=' + shq(stage),
      'B=' + shq(DATA_DIR),
      'MP=' + shq(MANAGED_PREFS_DIR),
      'LD=' + shq(DAEMON_PATH),
      'mkdir -p "$B"',
      'cp "$S/blocked.txt" "$B/blocked.txt"',
      'if [ -d "$S/profiles" ]; then mkdir -p "$B/profiles"; cp -R "$S/profiles/." "$B/profiles/"; fi',
      'chown -R root:wheel "$B"',
      'chmod -R u+rwX,go+rX,go-w "$B"'
    ];
    if (policyAction === 'write') {
      script.push(
        'mkdir -p "$MP"',
        '/usr/bin/plutil -convert xml1 -o "$B/com.google.Chrome.plist" "$S/policy.json"',
        'chmod 644 "$B/com.google.Chrome.plist"',
        'cp "$B/com.google.Chrome.plist" "$MP/com.google.Chrome.plist"',
        'chown root:wheel "$MP/com.google.Chrome.plist"',
        'chmod 644 "$MP/com.google.Chrome.plist"',
        'if [ ! -f "$LD" ]; then cp "$S/daemon.plist" "$LD"; chown root:wheel "$LD"; chmod 644 "$LD"; ' +
          '/bin/launchctl bootstrap system "$LD" 2>/dev/null || true; fi',
        '/usr/bin/killall cfprefsd 2>/dev/null || true'
      );
    } else if (policyAction === 'remove') {
      script.push(
        'rm -f "$MP/com.google.Chrome.plist" "$B/com.google.Chrome.plist"',
        'if [ -f "$LD" ]; then /bin/launchctl bootout system "$LD" 2>/dev/null || true; rm -f "$LD"; fi',
        '/usr/bin/killall cfprefsd 2>/dev/null || true'
      );
    }
    Sys.writeText(stage + '/apply.sh', script.join('\n') + '\n');
    Sys.sh('/bin/sh ' + shq(stage + '/apply.sh'), true);
  } catch (e) {
    if (e.errorNumber === -128) problems.push('Cancelled: no changes were made.');
    else problems.push("Couldn't save the changes: " + e.message);
  } finally {
    try { Sys.remove(stage); } catch (e) { /* ignore */ }
  }
  return problems;
}

function resourcesDir() {
  var r = Sys.env('BLOCKER_RESOURCES');
  if (!r) throw new Error('BLOCKER_RESOURCES is not set; start Blocker from the app.');
  return r;
}

// ---- Chrome control

var Chrome = {
  isRunning: function () {
    return String(Sys.sh('/usr/bin/pgrep -x "Google Chrome" >/dev/null && echo yes || echo no')).trim() === 'yes';
  },
  binary: function () {
    var candidates = ['/Applications/Google Chrome.app',
      USERS_ROOT + '/' + Sys.userName() + '/Applications/Google Chrome.app'];
    try {
      var found = String(Sys.sh('/usr/bin/mdfind "kMDItemCFBundleIdentifier == com.google.Chrome" 2>/dev/null | head -1')).trim();
      if (found) candidates.push(found);
    } catch (e) { /* ignore */ }
    for (var i = 0; i < candidates.length; i++) {
      var bin = candidates[i] + '/Contents/MacOS/Google Chrome';
      if (Sys.exists(bin)) return bin;
    }
    return null;
  },
  waitUntilClosed: function () {
    for (var i = 0; i < 25 && Chrome.isRunning(); i++) delay(0.2);
  },
  restart: function () {
    try { Application('Google Chrome').quit(); } catch (e) { /* not allowed to control Chrome; fall back */ }
    Chrome.waitUntilClosed();
    if (Chrome.isRunning()) { Sys.sh('/usr/bin/pkill -x "Google Chrome" || true'); Chrome.waitUntilClosed(); }
    if (Chrome.isRunning()) { Sys.sh('/usr/bin/pkill -9 -x "Google Chrome" || true'); Chrome.waitUntilClosed(); }
    try { Sys.sh('/usr/bin/open -b com.google.Chrome'); return true; } catch (e) { return false; }
  },
  openExtensionsPage: function (profileFolder) {
    var bin = Chrome.binary();
    if (!bin) throw new Error('Google Chrome was not found.');
    Sys.sh(shq(bin) + ' --profile-directory=' + shq(profileFolder) + ' chrome://extensions >/dev/null 2>&1 &');
  }
};

// ------------------------------------------------------------- the window

function Ui() {
  this.app = Sys.app();
  this.state = loadState();
  this.scope = null;          // null = all profiles, else a profile object
  this.profiles = [];
  this.installed = [];
  this.status = '';
  this.restartPending = false;
}

Ui.prototype.ask = function (fn) {
  try { this.app.activate(); return fn(); } catch (e) {
    if (e.errorNumber === -128) return null; // Cancel
    throw e;
  }
};
Ui.prototype.message = function (text, title) {
  var app = this.app;
  this.ask(function () {
    return app.displayDialog(text, { withTitle: title || APP_TITLE, buttons: ['OK'], defaultButton: 'OK' });
  });
};
Ui.prototype.confirm = function (text, title, okButton) {
  var app = this.app;
  var r = this.ask(function () {
    return app.displayDialog(text, { withTitle: title || APP_TITLE, buttons: ['Cancel', okButton],
      defaultButton: okButton, cancelButton: 'Cancel', withIcon: 'caution' });
  });
  return !!r;
};
Ui.prototype.input = function (prompt, title, okButton) {
  var app = this.app;
  var r = this.ask(function () {
    return app.displayDialog(prompt, { withTitle: title || APP_TITLE, defaultAnswer: '',
      buttons: ['Cancel', okButton], defaultButton: okButton, cancelButton: 'Cancel' });
  });
  return r ? r.textReturned : null;
};
Ui.prototype.choose = function (items, prompt, opts) {
  var app = this.app;
  opts = opts || {};
  var r = this.ask(function () {
    return app.chooseFromList(items, { withTitle: opts.title || APP_TITLE, withPrompt: prompt,
      okButtonName: opts.ok || 'Choose', cancelButtonName: opts.cancel || 'Cancel',
      multipleSelectionsAllowed: !!opts.multiple, defaultItems: opts.defaults || [] });
  });
  return r === false || r == null ? null : r;
};
Ui.prototype.setStatus = function (text) { this.status = text; };

Ui.prototype.load = function () {
  this.profiles = Scanner.listProfiles();
  this.installed = Scanner.scanExtensions(this.profiles);
  if (this.scope) {
    var key = this.scope.key;
    this.scope = this.profiles.filter(function (p) { return p.key === key; })[0] || null;
  }
};
Ui.prototype.multipleUsers = function (list) {
  var users = {};
  list.forEach(function (x) { users[x.user] = true; });
  return Object.keys(users).length > 1;
};
Ui.prototype.scopeRules = function () {
  return this.scope ? this.state.profileRules(this.scope.key) : new ProfileRules();
};
Ui.prototype.helperInstalled = function (p) { return Scanner.profileHasExtension(p.dir, HELPER_ID); };
Ui.prototype.scopeLabel = function (p) {
  if (!p) return 'All Chrome profiles on this computer';
  return 'Only the Chrome profile: ' + p.name + (this.multipleUsers(this.profiles) ? '  (Mac user ' + p.user + ')' : '');
};
Ui.prototype.banner = function () {
  var self = this;
  if (!this.scope) {
    var n = this.profiles.filter(function (p) {
      return self.state.profiles[p.key] && !self.state.profiles[p.key].isEmpty();
    }).length;
    return 'Blocks made here apply to every Chrome profile.' +
      (n ? ' (' + n + ' profile(s) have their own extra blocks.)' : '');
  }
  if (this.helperInstalled(this.scope)) {
    return 'Blocker helper is set up in this profile. Changes apply within about 30 seconds.';
  }
  return (this.scopeRules().isEmpty() ? '' : '⚠️ This profile\'s blocks are NOT working yet. ') +
    'One-time setup needed: choose "Set up the Blocker helper in this profile".';
};

// Apply an edit to a copy of the state, write it, keep it.
Ui.prototype.change = function (edit, successMessage, profileOnly) {
  var before = this.state;
  var after = before.clone();
  edit(after);
  var problems = applyState(before, after, []);
  if (problems.length) {
    // Keep the old state if nothing was written (e.g. password cancelled).
    this.state = loadState();
    this.setStatus('⚠️ ' + problems.join(' '));
    return false;
  }
  this.state = after;
  this.setStatus('✅ ' + successMessage);
  if (!profileOnly && Chrome.isRunning()) {
    this.restartPending = true;
    this.status += ' Chrome is open: choose "Restart Chrome to apply" to make it take effect now.';
  }
  return true;
};

Ui.prototype.run = function () {
  this.load();
  var M = {
    scope: 'Apply to: change…',
    block: 'Block a website…',
    unblock: 'Unblock websites…',
    ext: 'Block extensions (turn off / uninstall / allow)…',
    helper: 'Set up the Blocker helper in this profile…',
    restart: 'Restart Chrome to apply',
    refresh: 'Refresh',
    quit: 'Quit'
  };
  while (true) {
    var allLabel = 'Turn off ALL Chrome extensions (they stay installed): ' +
      (this.state.blockAllExtensions ? 'ON — choose to turn back on' : 'OFF — choose to turn them all off');
    var items = [M.scope, M.block, M.unblock, M.ext];
    if (!this.scope) items.push(allLabel); else items.push(M.helper);
    items.push(this.restartPending ? M.restart + '  ← recommended' : M.restart, M.refresh, M.quit);
    var prompt = 'Apply to: ' + this.scopeLabel(this.scope) + '\n' + this.banner() +
      (this.status ? '\n\n' + this.status : '') + '\n\nWhat would you like to do?';
    var pick = this.choose(items, prompt, { ok: 'Choose', cancel: 'Quit' });
    if (!pick) return;
    var c = pick[0];
    this.status = '';
    try {
      if (c === M.scope) this.chooseScope();
      else if (c === M.block) this.blockSite();
      else if (c === M.unblock) this.unblockSites();
      else if (c === M.ext) this.extensions();
      else if (c === allLabel) this.toggleBlockAll();
      else if (c === M.helper) this.setUpHelper();
      else if (c.indexOf(M.restart) === 0) this.restartChrome();
      else if (c === M.refresh) { this.load(); this.setStatus('Refreshed.'); }
      else if (c === M.quit) return;
    } catch (e) {
      this.setStatus('⚠️ Something went wrong: ' + e.message);
    }
  }
};

Ui.prototype.chooseScope = function () {
  var self = this;
  this.load();
  var labels = [this.scopeLabel(null)].concat(this.profiles.map(function (p) { return self.scopeLabel(p); }));
  var pick = this.choose(labels, 'Choose where to apply blocks:',
    { defaults: [this.scopeLabel(this.scope)], ok: 'Select' });
  if (!pick) return;
  var i = labels.indexOf(pick[0]);
  this.scope = i <= 0 ? null : this.profiles[i - 1];
};

Ui.prototype.blockSite = function () {
  var text = this.input('Type a website (like youtube.com) or paste a link:', 'Block a website', 'Block website');
  if (text == null) return;
  var domain = DomainUtil.normalize(text);
  if (!domain) {
    this.setStatus('⚠️ "' + text.trim() + '" isn\'t a website address. Try something like example.com.');
    return;
  }
  if (this.state.sites[domain]) { this.setStatus(domain + ' is already blocked in all profiles.'); return; }
  if (!this.scope) {
    this.change(function (st) { st.sites[domain] = true; },
      'Blocked ' + domain + ' (and all of its pages) in every Chrome profile.');
  } else {
    var key = this.scope.key;
    if (this.scopeRules().sites[domain]) { this.setStatus(domain + ' is already blocked in this profile.'); return; }
    this.change(function (st) { st.forProfile(key).sites[domain] = true; },
      'Blocked ' + domain + ' in the profile "' + this.scope.name + '".' + this.helperNote(), true);
  }
};

Ui.prototype.unblockSites = function () {
  var self = this;
  var ALL = '    (blocked in all profiles)';
  var items = [];
  if (!this.scope) {
    items = this.state.urlBlocklist();
  } else {
    items = ordinalSort(Object.keys(this.scopeRules().sites))
      .concat(this.state.urlBlocklist().map(function (s) { return s + ALL; }));
  }
  if (!items.length) { this.setStatus('No websites are blocked here.'); return; }
  var pick = this.choose(items, 'Choose the website(s) to unblock (hold ⌘ to choose more than one):',
    { multiple: true, ok: 'Unblock selected' });
  if (!pick) return;
  if (this.scope && pick.some(function (s) { return s.indexOf(ALL) > 0; })) {
    this.setStatus('⚠️ Sites marked "blocked in all profiles" can only be unblocked with "Apply to" set to All Chrome profiles.');
    pick = pick.filter(function (s) { return s.indexOf(ALL) < 0; });
    if (!pick.length) return;
  }
  var warn = this.status;
  if (!this.scope) {
    this.change(function (st) { pick.forEach(function (d) { delete st.sites[d]; }); },
      'Unblocked ' + pick.join(', ') + ' for all profiles.');
  } else {
    var key = this.scope.key;
    this.change(function (st) { pick.forEach(function (d) { delete st.forProfile(key).sites[d]; }); },
      'Unblocked ' + pick.join(', ') + ' in "' + self.scope.name + '".', true);
  }
  if (warn) this.status = warn + '\n' + this.status;
};

Ui.prototype.helperNote = function () {
  if (!this.scope) return '';
  return this.helperInstalled(this.scope) ? ' (applies within about 30 seconds)'
    : ' Set up the Blocker helper in this profile for it to take effect.';
};

Ui.prototype.statusOf = function (id) {
  var st = this.state;
  if (st.removed[id]) return 'Uninstalled (all profiles)';
  if (st.extensions[id] || st.blockAllExtensions) return 'Turned off (all profiles)';
  if (this.scope) {
    var r = this.scopeRules();
    if (r.uninstall[id]) return 'Uninstall (this profile)';
    if (r.turnOff[id]) return 'Turned off (this profile)';
    return 'On';
  }
  var n = Object.keys(st.profiles).filter(function (k) {
    return st.profiles[k].turnOff[id] || st.profiles[k].uninstall[id];
  }).length;
  return n ? 'Off in ' + n + ' profile(s), on in others' : 'On';
};

Ui.prototype.extensionRows = function () {
  var self = this;
  var source = this.installed;
  if (this.scope) {
    source = source.filter(function (x) { return x.user === self.scope.user && x.profile === self.scope.folder; });
  }
  var multi = this.multipleUsers(this.installed);
  var rows = {}, order = [];
  source.forEach(function (x) {
    if (!rows[x.id]) { rows[x.id] = { id: x.id, name: x.name, profiles: [] }; order.push(x.id); }
    var label = multi ? x.user + ': ' + x.profileName : x.profileName;
    if (rows[x.id].profiles.indexOf(label) < 0) rows[x.id].profiles.push(label);
  });
  var known = {};
  [this.state.extensions, this.state.removed].forEach(function (m) {
    Object.keys(m).forEach(function (id) { known[id] = m[id]; });
  });
  if (this.scope) {
    var r = this.scopeRules();
    [r.turnOff, r.uninstall].forEach(function (m) { Object.keys(m).forEach(function (id) { known[id] = m[id]; }); });
  }
  Object.keys(known).forEach(function (id) {
    if (!rows[id]) { rows[id] = { id: id, name: known[id], profiles: ['(not installed here right now)'] }; order.push(id); }
  });
  var list = order.map(function (id) { return rows[id]; });
  list.sort(function (a, b) { return a.name.toLowerCase().localeCompare(b.name.toLowerCase()); });
  var names = {};
  list.forEach(function (r) { names[r.name] = (names[r.name] || 0) + 1; });
  list.forEach(function (r) {
    r.label = r.name + (names[r.name] > 1 ? ' [' + r.id + ']' : '') + '  —  ' + self.statusOf(r.id) +
      '  —  ' + r.profiles.join(', ');
  });
  return list;
};

Ui.prototype.extensions = function () {
  this.load();
  var rows = this.extensionRows();
  var TYPE = '✏️  Type an extension\'s name, or paste its Chrome Web Store link…';
  var items = [TYPE].concat(rows.map(function (r) { return r.label; }));
  var pick = this.choose(items,
    'Choose extension(s) (hold ⌘ to choose more than one), then choose what to do.\n' +
    '"Turn off" keeps it installed but stops it working. "Uninstall" removes it from Chrome.\n\n' +
    (rows.length ? '' : (this.scope ? 'No extensions in this Chrome profile.' : 'No Chrome extensions found on this computer.')),
    { multiple: true, ok: 'Next' });
  if (!pick) return;
  var chosen;
  if (pick.indexOf(TYPE) >= 0) {
    var text = this.input('Type an extension\'s name, or paste its Chrome Web Store link:', 'Block extensions', 'Next');
    if (text == null || !text.trim()) return;
    var res = ExtensionMatcher.find(text, rows);
    if (res.ambiguous.length) {
      this.setStatus('⚠️ More than one extension matches "' + text.trim() + '": ' + res.ambiguous.join(', ') +
        '. Type more of the name, or pick the one you want from the list.');
      return;
    }
    if (!res.ids.length) {
      this.setStatus('⚠️ No Chrome extension in this list is called "' + text.trim() + '". Check the spelling, ' +
        'or open the extension\'s page in the Chrome Web Store and paste the link from the address bar.');
      return;
    }
    var id = res.ids[0];
    chosen = [rows.filter(function (r) { return r.id === id; })[0] || { id: id, name: id }];
  } else {
    chosen = rows.filter(function (r) { return pick.indexOf(r.label) >= 0; });
  }
  if (!chosen.length) return;

  var A = { off: 'Turn off (keep installed)', un: 'Uninstall from Chrome', allow: 'Turn back on / allow' };
  var names = chosen.map(function (r) { return '"' + r.name + '"'; }).join(', ');
  var act = this.choose([A.off, A.un, A.allow], 'What should happen to ' + names + '?', { ok: 'Apply' });
  if (!act) return;
  this.applyToExtensions(chosen, act[0] === A.off ? 'off' : act[0] === A.un ? 'uninstall' : 'allow', names);
};

Ui.prototype.applyToExtensions = function (chosen, action, names) {
  var self = this, st0 = this.state;
  var where = this.scope ? 'the profile "' + this.scope.name + '"' : 'every Chrome profile';
  if (action === 'uninstall' && !this.confirm('Uninstall ' + names + ' from ' + where + '?\n\n' +
      (this.scope ? 'It\'s turned off in that profile right away, and Chrome shows a page there asking to confirm the removal.'
        : 'Chrome will remove it, including its settings and data, and it can\'t be installed again until you choose "Turn back on / allow" here.') +
      '\n\nIf you only want to stop it working for now, click Cancel and use "Turn off (keep installed)" instead.',
      'Uninstall extension', 'Uninstall')) return;

  if (!this.scope) {
    if (action === 'off') {
      this.change(function (st) { chosen.forEach(function (r) { st.turnOff(r.id, r.name); }); },
        'Turned off ' + names + ' in every profile. It stays installed, but Chrome won\'t let it run.');
    } else if (action === 'uninstall') {
      this.change(function (st) { chosen.forEach(function (r) { st.uninstall(r.id, r.name); }); },
        'Uninstalling ' + names + ' from every profile.');
    } else {
      var msg = 'Allowed ' + names + ' again in all profiles.' +
        (chosen.some(function (r) { return st0.removed[r.id]; }) ?
          ' Uninstalled extensions can now be reinstalled from the Chrome Web Store.' : '');
      if (st0.blockAllExtensions) msg += ' ("Turn off ALL" is still on.)';
      if (chosen.some(function (r) {
        return Object.keys(st0.profiles).some(function (k) {
          return st0.profiles[k].turnOff[r.id] || st0.profiles[k].uninstall[r.id];
        });
      })) msg += ' Some profiles still have their own block on it; choose that profile in "Apply to" to change it.';
      this.change(function (st) { chosen.forEach(function (r) { st.allow(r.id); }); }, msg);
    }
    return;
  }
  var key = this.scope.key, note = this.helperNote();
  if (action === 'off') {
    this.change(function (st) {
      chosen.forEach(function (r) { delete st.forProfile(key).uninstall[r.id]; st.forProfile(key).turnOff[r.id] = r.name; });
    }, 'Turned off ' + names + ' in ' + where + '.' + note, true);
  } else if (action === 'uninstall') {
    this.change(function (st) {
      chosen.forEach(function (r) { delete st.forProfile(key).turnOff[r.id]; st.forProfile(key).uninstall[r.id] = r.name; });
    }, 'Uninstalling ' + names + ' from ' + where + '. Confirm on the page that opens in that profile.' + note, true);
  } else {
    var m = 'Allowed ' + names + ' again in ' + where + '.' + note;
    if (st0.blockAllExtensions || chosen.some(function (r) { return st0.extensions[r.id] || st0.removed[r.id]; })) {
      m += ' Note: it\'s also blocked for ALL profiles; set "Apply to" to All Chrome profiles to change that.';
    }
    this.change(function (st) {
      chosen.forEach(function (r) { delete st.forProfile(key).turnOff[r.id]; delete st.forProfile(key).uninstall[r.id]; });
    }, m, true);
  }
};

Ui.prototype.toggleBlockAll = function () {
  var on = !this.state.blockAllExtensions;
  this.change(function (st) { st.blockAllExtensions = on; },
    on ? 'Turned off ALL Chrome extensions in every profile (they stay installed).'
      : 'Chrome extensions are allowed again (except ones you turned off one by one).');
};

Ui.prototype.setUpHelper = function () {
  var p = this.scope;
  if (!p) return;
  var problems = applyState(this.state, this.state, [p.key]);
  if (problems.length) { this.setStatus('⚠️ ' + problems.join(' ')); return; }
  var folder = helperFolderFor(p.key);
  try { this.app.setTheClipboardTo(folder); } catch (e) { /* ignore */ }
  var opened = true;
  if (p.user === Sys.userName()) {
    try { Chrome.openExtensionsPage(p.folder); } catch (e) { opened = false; this.setStatus('⚠️ Couldn\'t open Chrome: ' + e.message); }
  } else {
    opened = false;
  }
  this.message((opened ? 'Chrome is opening its Extensions page in the profile "' + p.name + '".\n' +
      '(If it doesn\'t, open Chrome in that profile and go to chrome://extensions)'
      : 'Open Chrome in the profile "' + p.name + '"' + (p.user !== Sys.userName() ? ' (signed in to the Mac as ' + p.user + ')' : '') +
        ' and go to chrome://extensions') +
    '\n\n1.  Turn on "Developer mode" (switch in the top-right corner).\n' +
    '2.  Click "Load unpacked".\n' +
    '3.  In the window that opens, press ⌘⇧G (Command-Shift-G), press ⌘V to paste this folder ' +
    '(already copied for you), press Return, then click "Select":\n\n     ' + folder + '\n\n' +
    '4.  "Blocker helper" appears in the list. Leave Developer mode on.\n\nThen come back here and click OK.',
    'Set up Blocker in this Chrome profile');
  var ok = this.helperInstalled(p);
  this.setStatus(ok ? '✅ Blocker helper is set up in "' + p.name + '".'
    : '⚠️ Blocker can\'t see the helper in "' + p.name + '" yet. If you finished the steps, wait a few seconds and choose Refresh.');
};

Ui.prototype.restartChrome = function () {
  if (Chrome.isRunning() && !this.confirm('Chrome will close and reopen. Save anything you\'re typing in Chrome first.\n\nRestart Chrome now?',
      'Restart Chrome', 'Restart Chrome')) return;
  try {
    var ok = Chrome.restart();
    this.setStatus(ok ? '✅ Chrome restarted. Your blocks are now active.'
      : 'Chrome was closed. Open it again and your blocks will be active.');
    this.restartPending = false;
  } catch (e) {
    this.setStatus('⚠️ Couldn\'t restart Chrome: ' + e.message + ' Close and reopen Chrome yourself.');
  }
};

// ----------------------------------------------------------- command line

function runCommand(args) {
  if (!Sys.isRoot()) return 2;
  var before = loadState();
  var after = before.clone();
  var extra = [];
  if (args.length === 4 && args[0] === '--profile') {
    var key = args[1], cmd = args[2].toLowerCase(), value = args[3];
    if (key.indexOf('\\') <= 0) return 3;
    var r = after.forProfile(key);
    if (cmd === '--block-site' || cmd === '--unblock-site') {
      var d = DomainUtil.normalize(value);
      if (!d) return 3;
      if (cmd === '--block-site') r.sites[d] = true; else delete r.sites[d];
    } else if (cmd === '--turn-off-extension' || cmd === '--uninstall-extension' || cmd === '--allow-extension') {
      var id = DomainUtil.extractExtensionId(value);
      if (!id) return 3;
      delete r.turnOff[id];
      delete r.uninstall[id];
      if (cmd === '--turn-off-extension') r.turnOff[id] = id;
      else if (cmd === '--uninstall-extension') r.uninstall[id] = id;
    } else {
      return 2;
    }
    extra = [key];
  } else {
    if (args.length !== 2) return 2;
    var c = args[0].toLowerCase();
    if (c === '--block-site' || c === '--unblock-site') {
      var dom = DomainUtil.normalize(args[1]);
      if (!dom) return 3;
      if (c === '--block-site') after.sites[dom] = true; else delete after.sites[dom];
    } else if (['--allow-extension', '--block-extension', '--turn-off-extension', '--uninstall-extension',
      '--unblock-extension'].indexOf(c) >= 0) {
      var eid = DomainUtil.extractExtensionId(args[1]);
      if (!eid) return 3;
      if (c === '--uninstall-extension') after.uninstall(eid, eid);
      else if (c === '--block-extension' || c === '--turn-off-extension') after.turnOff(eid, eid);
      else after.allow(eid);
    } else if (c === '--block-all-extensions') {
      after.blockAllExtensions = args[1].toLowerCase() === 'on';
    } else {
      return 2;
    }
  }
  return applyState(before, after, extra).length ? 4 : 0;
}

// ------------------------------------------------------------- entry point

// osascript calls run(argv).
function run(argv) {
  Sys.init();
  if (argv && argv.length) {
    var code = 2;
    try { code = runCommand(argv); } catch (e) { code = 4; }
    Sys.exit(code);
    return;
  }
  new Ui().run();
}

// For tests under Node.js.
if (typeof module !== 'undefined' && module.exports) {
  module.exports = {
    DomainUtil: DomainUtil, BlockState: BlockState, ProfileRules: ProfileRules,
    mergePolicyList: mergePolicyList, mergeExtensionSettings: mergeExtensionSettings,
    buildPolicy: buildPolicy, ExtensionMatcher: ExtensionMatcher, helperFolderFor: helperFolderFor,
    versionKey: versionKey, canonicalJson: canonicalJson, HELPER_ID: HELPER_ID
  };
}
