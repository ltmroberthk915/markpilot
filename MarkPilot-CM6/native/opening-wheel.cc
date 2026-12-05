// Only the top-level HWND created by this Electron main thread may be armed.
#define WIN32_LEAN_AND_MEAN
#define NOMINMAX
#include <windows.h>
#include <commctrl.h>
#include <node_api.h>
#include <array>
#include <climits>
#include <cstring>
#include <new>

namespace {
constexpr UINT_PTR kSubclass = 0x4d505732;
const napi_type_tag kGateTag = {0x8ea353c621784f3aULL, 0xa607ab1372540d2aULL};
enum class End : unsigned { Open, Painted, Closed, OtherInput, Hidden, Full, Navigation };
struct Packet {
  UINT message;
  WPARAM keys;
  LPARAM point;
  unsigned repeats;
};
struct Gate {
  HWND window = nullptr;
  unsigned refs = 1;
  unsigned held = 0, sent = 0, head = 0, runs = 0;
  ULONGLONG first = 0;
  unsigned before_first_release = 0;
  Packet first_packet = {};
  bool forwarding = false;
  End reason = End::Open;
  std::array<Packet,256> packets;
  void DropRef() { if (--refs == 0) delete this; }
};
LRESULT CALLBACK OnMessage(HWND,UINT,WPARAM,LPARAM,UINT_PTR,DWORD_PTR);
struct Pin {
  explicit Pin(Gate* state):state(state) { ++state->refs; }
  ~Pin() { state->DropRef(); }
  Gate* state;
};
bool IsOwned(HWND w) {
  DWORD process=0;
  return w && GetWindowThreadProcessId(w,&process)==GetCurrentThreadId()
      && process==GetCurrentProcessId() && GetAncestor(w,GA_ROOT)==w;
}
void Detach(Gate* gate, End reason) {
  if (!gate->window) return;
  const HWND w=gate->window;
  gate->window=nullptr;
  gate->reason=reason;
  RemoveWindowSubclass(w,OnMessage,kSubclass);
  gate->DropRef();
}
bool Push(Gate* gate, UINT msg, WPARAM keys, LPARAM point) {
  if (gate->runs) {
    auto& last=gate->packets[(gate->head+gate->runs-1)%gate->packets.size()];
    if (last.message==msg && last.keys==keys && last.point==point && last.repeats<UINT_MAX) {
      ++last.repeats;
      ++gate->held;
      return true;
    }
  }
  if (gate->runs==gate->packets.size()) return false;
  if (!gate->held) gate->first=GetTickCount64();
  gate->packets[(gate->head+gate->runs)%gate->packets.size()]={msg,keys,point,1};
  ++gate->runs;
  ++gate->held;
  return true;
}
bool ForwardOne(Gate* gate) {
  const HWND w=gate->window;
  if (!w || !gate->runs) return false;
  if (!IsOwned(w) || !IsWindowVisible(w)) {
    Detach(gate,End::Hidden);
    return false;
  }
  auto& run=gate->packets[gate->head];
  const Packet item=run;
  if (!--run.repeats) {
    gate->head=(gate->head+1)%gate->packets.size();
    --gate->runs;
  }
  if (!gate->sent) {
    gate->before_first_release=static_cast<unsigned>(GetTickCount64()-gate->first);
    gate->first_packet=item;
  }
  ++gate->sent;
  // SendMessage to our own thread enters our subclass before any callback.
  // Clear this bypass at entry so a nested user message is still ordered.
  gate->forwarding=true;
  SendMessageW(w,item.message,item.keys,item.point);
  return true;
}
void FlushBeforeNewIntent(Gate* gate,End reason) {
  while (gate->window && gate->runs) ForwardOne(gate);
  Detach(gate,reason);
}
LRESULT CALLBACK OnMessage(HWND w,UINT msg,WPARAM wp,LPARAM lp,UINT_PTR,DWORD_PTR data) {
  auto* gate=reinterpret_cast<Gate*>(data);
  Pin live(gate);
  if (gate->forwarding && (msg==WM_MOUSEWHEEL || msg==WM_MOUSEHWHEEL)) {
    gate->forwarding=false;
    return DefSubclassProc(w,msg,wp,lp);
  }
  if (msg==WM_NCDESTROY) {
    Detach(gate,End::Closed);
  } else if ((msg==WM_SHOWWINDOW && !wp) || (msg==WM_ACTIVATE && LOWORD(wp)==WA_INACTIVE)
             || (msg==WM_KILLFOCUS && GetAncestor(reinterpret_cast<HWND>(wp),GA_ROOT)!=w)) {
    Detach(gate,End::Hidden);
  } else if (msg==WM_MOUSEWHEEL || msg==WM_MOUSEHWHEEL) {
    if (LOWORD(wp) || GetKeyState(VK_MENU)<0 || GetKeyState(VK_LWIN)<0 || GetKeyState(VK_RWIN)<0)
      FlushBeforeNewIntent(gate,End::OtherInput);
    else if (IsWindowVisible(w)) {
      if (Push(gate,msg,wp,lp)) return 0;
      FlushBeforeNewIntent(gate,End::Full);
    }
  } else if (msg==WM_KEYDOWN || msg==WM_SYSKEYDOWN || msg==WM_LBUTTONDOWN ||
             msg==WM_RBUTTONDOWN || msg==WM_MBUTTONDOWN || msg==WM_XBUTTONDOWN) {
    FlushBeforeNewIntent(gate,End::OtherInput);
  }
  return DefSubclassProc(w,msg,wp,lp);
}
bool ArmWindow(Gate* gate,HWND window) {
  DWORD_PTR previous=0;
  if (!IsOwned(window) || GetWindowSubclass(window,OnMessage,kSubclass,&previous)) return false;
  if (!SetWindowSubclass(window,OnMessage,kSubclass,reinterpret_cast<DWORD_PTR>(gate))) return false;
  gate->window=window;
  ++gate->refs;
  return true;
}
void Finalize(napi_env,void* value,void*) {
  auto* gate=static_cast<Gate*>(value);
  Detach(gate,End::Closed);
  gate->DropRef();
}
napi_value Fail(napi_env env,const char* message) {
  napi_throw_error(env,nullptr,message);
  return nullptr;
}
napi_value Arm(napi_env env,napi_callback_info info) {
  size_t argc=1, bytes=0;
  napi_value arg,token;
  void* raw=nullptr;
  if(napi_get_cb_info(env,info,&argc,&arg,nullptr,nullptr)!=napi_ok || argc!=1 ||
     napi_get_buffer_info(env,arg,&raw,&bytes)!=napi_ok || bytes!=sizeof(HWND))
    return Fail(env,"Expected an owned BrowserWindow handle");
  HWND window=nullptr;
  std::memcpy(&window,raw,sizeof(window));
  auto* gate=new(std::nothrow) Gate;
  if(!gate)return Fail(env,"Unable to allocate opening input state");
  if(napi_create_external(env,gate,Finalize,nullptr,&token)!=napi_ok) {
    delete gate;return Fail(env,"Unable to create opening input token");
  }
  if(napi_type_tag_object(env,token,&kGateTag)!=napi_ok || !ArmWindow(gate,window))
    return Fail(env,"The window is unavailable or already armed");
  return token;
}
Gate* ReadGate(napi_env env,napi_value arg) {
  void* raw=nullptr;bool tagged=false;
  if(napi_check_object_type_tag(env,arg,&kGateTag,&tagged)!=napi_ok || !tagged ||
     napi_get_value_external(env,arg,&raw)!=napi_ok) {
    Fail(env,"Expected the opening input token");return nullptr;
  }
  return static_cast<Gate*>(raw);
}
napi_value Status(napi_env env,const Gate& gate) {
  napi_value result;
  if(napi_create_object(env,&result)!=napi_ok)return nullptr;
  auto field=[&](const char* key,unsigned value){
    napi_value n;
    if(napi_create_uint32(env,value,&n)==napi_ok)napi_set_named_property(env,result,key,n);
  };
  field("held",gate.held);field("delivered",gate.sent);field("waitMs",gate.before_first_release);
  field("reason",static_cast<unsigned>(gate.reason));
  return result;
}
napi_value Step(napi_env env,napi_callback_info info) {
  size_t argc=2; napi_value args[2]; uint32_t budget=0;
  if(napi_get_cb_info(env,info,&argc,args,nullptr,nullptr)!=napi_ok || argc!=2 ||
     napi_get_value_uint32(env,args[1],&budget)!=napi_ok || budget<1 || budget>2)
    return Fail(env,"Expected an opening token and a packet budget of one or two");
  Gate* gate=ReadGate(env,args[0]);if(!gate)return nullptr;
  if (gate->window && !gate->runs) Detach(gate,End::Painted);
  if (gate->window) {
    const bool first=!gate->sent;
    const bool single=first && gate->held==1;
    const auto first_in_batch=gate->packets[gate->head];
    ForwardOne(gate);
    if (gate->window && gate->runs && !first && budget==2) {
      const auto queued=gate->packets[gate->head];
      const auto& basis=gate->first_packet;
      if (first_in_batch.message==basis.message && queued.message==basis.message &&
          first_in_batch.keys==basis.keys && queued.keys==basis.keys &&
          first_in_batch.point==basis.point && queued.point==basis.point) ForwardOne(gate);
    }
    // A single pending packet has its ordinary native route immediately after paint.
    // Keep the guard only when multiple physical inputs actually accumulated.
    if (single && !gate->runs) Detach(gate,End::Painted);
  }
  return Status(env,*gate);
}
napi_value Cancel(napi_env env,napi_callback_info info) {
  size_t argc=1;napi_value arg;
  if(napi_get_cb_info(env,info,&argc,&arg,nullptr,nullptr)!=napi_ok || argc!=1)
    return Fail(env,"Expected an opening token");
  Gate* gate=ReadGate(env,arg);if(!gate)return nullptr;
  Detach(gate,End::Navigation);
  return Status(env,*gate);
}
}
napi_value QualifyWorkerDirectory(napi_env, napi_callback_info);
NAPI_MODULE_INIT() {
  napi_property_descriptor api[]={
    {"arm",nullptr,Arm,nullptr,nullptr,nullptr,napi_default,nullptr},
    {"step",nullptr,Step,nullptr,nullptr,nullptr,napi_default,nullptr},
    {"cancel",nullptr,Cancel,nullptr,nullptr,nullptr,napi_default,nullptr},
    {"qualifyWorkerDirectory",nullptr,QualifyWorkerDirectory,nullptr,nullptr,nullptr,napi_default,nullptr}
  };
  if(napi_define_properties(env,exports,std::size(api),api)!=napi_ok)return nullptr;
  return exports;
}
