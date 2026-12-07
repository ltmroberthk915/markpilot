// Read directory identity and permissions on a libuv worker. Unknown Windows
// ACL forms stay on the existing managed qualification path.
#define WIN32_LEAN_AND_MEAN
#define NOMINMAX
#include <windows.h>
#include <aclapi.h>
#include <sddl.h>
#include <shlobj.h>
#include <node_api.h>
#include <array>
#include <memory>
#include <string>
#include <vector>

namespace {
using String = std::wstring;
enum class Verdict { Accept, Reject, Unknown };
struct Directory { String path, owner, sddl; };
struct Request {
  napi_deferred promise{};
  napi_async_work work{};
  String lease, base, sid;
  std::vector<Directory> checks;
  Verdict verdict = Verdict::Unknown;
};
struct Close { void operator()(void* h) const { CloseHandle(h); } };
struct Free { void operator()(void* p) const { LocalFree(p); } };
using Handle = std::unique_ptr<void, Close>;
using Local = std::unique_ptr<void, Free>;

String Sid(PSID value) {
  LPWSTR text = nullptr;
  if (!value || !IsValidSid(value) || !ConvertSidToStringSidW(value, &text)) return {};
  Local holder(text);
  return text;
}
String User() {
  HANDLE raw = nullptr;
  if (!OpenProcessToken(GetCurrentProcess(), TOKEN_QUERY, &raw)) return {};
  Handle token(raw);
  DWORD size = 0;
  GetTokenInformation(raw, TokenUser, nullptr, 0, &size);
  if (!size || size > 65536) return {};
  std::vector<BYTE> data(size);
  if (!GetTokenInformation(raw, TokenUser, data.data(), size, &size)) return {};
  return Sid(reinterpret_cast<TOKEN_USER*>(data.data())->User.Sid);
}
bool Trusted(const String& sid, const String& user) {
  return sid == user || sid == L"S-1-5-18" || sid == L"S-1-5-32-544" ||
    sid == L"S-1-5-80-956008885-3418522649-1831038044-1853292631-2271478464";
}
Verdict Inspect(const String& path, bool privateDir, Request& r) {
  HANDLE h = CreateFileW(path.c_str(), FILE_READ_ATTRIBUTES | READ_CONTROL,
    FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE, nullptr, OPEN_EXISTING,
    FILE_FLAG_BACKUP_SEMANTICS | FILE_FLAG_OPEN_REPARSE_POINT, nullptr);
  if (h == INVALID_HANDLE_VALUE) return Verdict::Unknown;
  Handle dir(h);
  BY_HANDLE_FILE_INFORMATION info{};
  if (!GetFileInformationByHandle(h, &info)) return Verdict::Unknown;
  if (!(info.dwFileAttributes & FILE_ATTRIBUTE_DIRECTORY) ||
      (info.dwFileAttributes & FILE_ATTRIBUTE_REPARSE_POINT)) return Verdict::Reject;
  PSID owner = nullptr;
  PACL acl = nullptr;
  PSECURITY_DESCRIPTOR descriptor = nullptr;
  constexpr auto flags = OWNER_SECURITY_INFORMATION | DACL_SECURITY_INFORMATION;
  if (GetSecurityInfo(h, SE_FILE_OBJECT, flags, &owner, nullptr, &acl, nullptr, &descriptor)
      != ERROR_SUCCESS) return Verdict::Unknown;
  Local holder(descriptor);
  const String ownerName = Sid(owner);
  if (!acl) return Verdict::Reject;
  if (ownerName.empty() || !IsValidAcl(acl) || !acl->AceCount) return Verdict::Unknown;
  if (!Trusted(ownerName, r.sid)) return Verdict::Reject;
  for (DWORD i = 0; i < acl->AceCount; ++i) {
    void* raw = nullptr;
    if (!GetAce(acl, i, &raw)) return Verdict::Unknown;
    auto* ace = static_cast<ACCESS_ALLOWED_ACE*>(raw);
    if (ace->Header.AceType != ACCESS_ALLOWED_ACE_TYPE && ace->Header.AceType != ACCESS_DENIED_ACE_TYPE)
      return Verdict::Unknown;
    constexpr size_t offset = offsetof(ACCESS_ALLOWED_ACE, SidStart);
    if ((ace->Header.AceFlags & ~VALID_INHERIT_FLAGS) || ace->Header.AceSize < offset + 8)
      return Verdict::Unknown;
    const auto* sid = reinterpret_cast<const SID*>(&ace->SidStart);
    if (sid->Revision != SID_REVISION || sid->SubAuthorityCount > SID_MAX_SUB_AUTHORITIES ||
        offset + GetSidLengthRequired(sid->SubAuthorityCount) > ace->Header.AceSize) return Verdict::Unknown;
    const String trustee = Sid(&ace->SidStart);
    if (trustee.empty()) return Verdict::Unknown;
    if (ace->Header.AceType == ACCESS_DENIED_ACE_TYPE) continue;
    const bool inheritOnly = (ace->Header.AceFlags & INHERIT_ONLY_ACE) != 0;
    if (Trusted(trustee, r.sid) || (inheritOnly && trustee == L"S-1-3-0")) continue;
    if ((!inheritOnly && (ace->Mask & 0x500D0040)) ||
        (privateDir && (ace->Mask & 0x500D0156))) return Verdict::Reject;
  }
  LPWSTR sddl = nullptr;
  if (!ConvertSecurityDescriptorToStringSecurityDescriptorW(descriptor, SDDL_REVISION_1,
      flags, &sddl, nullptr)) return Verdict::Unknown;
  Local sddlHolder(sddl);
  r.checks.push_back({path, ownerName, sddl});
  return Verdict::Accept;
}
bool Equal(const String& a, const String& b) {
  return CompareStringOrdinal(a.c_str(), -1, b.c_str(), -1, TRUE) == CSTR_EQUAL;
}
bool SimplePath(const String& s) {
  if (s.size() < 3 || s[1] != L':' || s[2] != L'\\' ||
      !((s[0] >= L'A' && s[0] <= L'Z') || (s[0] >= L'a' && s[0] <= L'z'))) return false;
  wchar_t normalized[MAX_PATH];
  DWORD length = GetFullPathNameW(s.c_str(), MAX_PATH, normalized, nullptr);
  return length && length < MAX_PATH && Equal(s, normalized);
}
String Parent(const String& path) {
  if (path.size() <= 3) return {};
  auto i = path.rfind(L'\\');
  return path.substr(0, i == 2 ? 3 : i);
}
void Qualify(Request& r) {
  r.sid = User();
  if (r.sid.empty()) return;
  PWSTR known = nullptr;
  if (FAILED(SHGetKnownFolderPath(FOLDERID_LocalAppData, 0, nullptr, &known))) return;
  std::unique_ptr<wchar_t, decltype(&CoTaskMemFree)> knownOwner(known, CoTaskMemFree);
  wchar_t user[MAX_PATH];
  DWORD n = GetEnvironmentVariableW(L"USERPROFILE", user, MAX_PATH);
  if (!n || n >= MAX_PATH) return;
  const std::array<String,3> bases = {known, String(user) + L"\\AppData\\Local", user};
  if (!r.lease.empty() && (!SimplePath(r.lease) || r.lease.size() + 16 > 240)) return;
  for (const String& base : bases) {
    if (base.size() > 180 || !SimplePath(base)) return;
    if (!r.lease.empty() && !Equal(Parent(r.lease), base)) continue;
    r.checks.clear();
    Verdict status = Verdict::Accept;
    for (String dir = base; !dir.empty() && status == Verdict::Accept; dir = Parent(dir))
      status = Inspect(dir, dir == base, r);
    if (status == Verdict::Unknown) return;
    if (status == Verdict::Reject) {
      if (!r.lease.empty()) { r.verdict = Verdict::Reject; return; }
      continue;
    }
    if (!r.lease.empty()) status = Inspect(r.lease, true, r);
    r.verdict = status;
    r.base = base;
    return;
  }
  r.verdict = Verdict::Reject;
}
void Execute(napi_env, void* data) {
  auto& r = *static_cast<Request*>(data);
  try { Qualify(r); } catch (...) { r.verdict = Verdict::Unknown; }
}
napi_value Text(napi_env env, const String& s) {
  napi_value result = nullptr;
  napi_create_string_utf16(env, reinterpret_cast<const char16_t*>(s.data()), s.size(), &result);
  return result;
}
void Complete(napi_env env, napi_status status, void* data) {
  std::unique_ptr<Request> r(static_cast<Request*>(data));
  napi_value result;
  napi_get_null(env, &result);
  if (status == napi_ok && r->verdict == Verdict::Accept) {
    napi_create_object(env, &result);
    napi_set_named_property(env, result, "sid", Text(env, r->sid));
    napi_set_named_property(env, result, "base", Text(env, r->base));
    napi_set_named_property(env, result, "lease", Text(env, r->lease));
    napi_value rows;
    napi_create_array_with_length(env, r->checks.size(), &rows);
    for (uint32_t i = 0; i < r->checks.size(); ++i) {
      const auto& d = r->checks[i];
      napi_value row;
      napi_create_object(env, &row);
      napi_set_named_property(env,row,"path",Text(env,d.path));
      napi_set_named_property(env,row,"owner",Text(env,d.owner));
      napi_set_named_property(env,row,"sddl",Text(env,d.sddl));
      napi_set_element(env,rows,i,row);
    }
    napi_set_named_property(env,result,"checks",rows);
  } else if (status == napi_ok && r->verdict == Verdict::Reject) {
    napi_get_boolean(env,false,&result);
  }
  napi_resolve_deferred(env,r->promise,result);
  napi_delete_async_work(env,r->work);
}
napi_value Start(napi_env env, napi_callback_info info) {
  size_t argc = 1, length = 0;
  napi_value arg, promise;
  if (napi_get_cb_info(env,info,&argc,&arg,nullptr,nullptr) != napi_ok || argc != 1 ||
      napi_get_value_string_utf16(env,arg,nullptr,0,&length) != napi_ok || length >= MAX_PATH) {
    napi_throw_type_error(env,nullptr,"Expected a short worker directory"); return nullptr;
  }
  std::unique_ptr<Request> r(new Request());
  std::vector<char16_t> input(length+1);
  if (napi_get_value_string_utf16(env,arg,input.data(),input.size(),&length) != napi_ok) return nullptr;
  r->lease.assign(reinterpret_cast<const wchar_t*>(input.data()),length);
  if (r->lease.find(L'\0') != String::npos) { napi_throw_type_error(env,nullptr,"Invalid path"); return nullptr; }
  if (napi_create_promise(env,&r->promise,&promise) != napi_ok ||
      napi_create_async_work(env,nullptr,Text(env,L"MarkPilot directory qualification"),
        Execute,Complete,r.get(),&r->work) != napi_ok) return nullptr;
  if (napi_queue_async_work(env,r->work) != napi_ok) {
    napi_delete_async_work(env,r->work);
    napi_throw_error(env,nullptr,"Directory qualification unavailable"); return nullptr;
  }
  r.release();
  return promise;
}
} // namespace
napi_value QualifyWorkerDirectory(napi_env env, napi_callback_info info) {
  return Start(env, info);
}
