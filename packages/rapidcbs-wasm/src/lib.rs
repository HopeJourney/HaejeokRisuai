use std::collections::HashMap;

use rcbs::{
    Budget, CharContext, ChatContext, CompatFlags, Context, HostContext, JsStr, JsString,
    LLMsContext, Message, Module, Options, UserContext, Variables, render,
};
use serde::{Deserialize, Serialize};
use wasm_bindgen::prelude::*;

#[derive(Deserialize, Default)]
#[serde(default)]
struct WasmOptions {
    compat_mode: Option<String>,
    visualize: bool,
    run_var: bool,
    rm_var: bool,
    depth_budget: Option<u32>,
    alloc_budget: Option<u32>,
}

#[derive(Deserialize, Default)]
#[serde(default)]
struct WasmUserContext {
    name: String,
    persona: String,
}

#[derive(Deserialize, Default)]
#[serde(default)]
struct WasmCharContext {
    id: String,
    name: String,
    nickname: String,
    scenario: String,
    description: String,
    personality: String,
    example_msg: String,
    greetings: Vec<String>,
    lorebooks: Vec<String>,
    emotions: Vec<String>,
    displays: Vec<String>,
    assets: Option<Vec<String>>,
    is_group: bool,
}

#[derive(Deserialize, Default)]
#[serde(default)]
struct WasmMessage {
    time: Option<f64>,
    role: String,
    data: String,
    json: String,
}

#[derive(Deserialize, Default)]
#[serde(default)]
struct WasmChatContext {
    id: String,
    note: String,
    msgs: Vec<WasmMessage>,
    lorebooks: Vec<String>,
    is_greeting: bool,
    greeting_index: Option<u32>,
    current_index: Option<u32>,
    current_role: Option<String>,
    default_role: Option<String>,
}

#[derive(Deserialize, Default)]
#[serde(default)]
struct WasmHostContext {
    version: String,
    platform: String,
    host_language: String,
    browser_language: String,
    screen_width: u32,
    screen_height: u32,
    max_context: u32,
    jailbreak_on: bool,
}

#[derive(Deserialize, Default)]
#[serde(default)]
struct WasmLLMsContext {
    full_name: String,
    short_name: String,
    internal_id: String,
    main_model: String,
    aux_model: String,
    format: String,
    provider: String,
    tokenizer: String,
    can_prefill: bool,
}

#[derive(Deserialize, Default)]
#[serde(default)]
struct WasmModule {
    lorebooks: Vec<String>,
    namespace: Option<String>,
    assets: Option<Vec<String>>,
}

#[derive(Deserialize, Default)]
#[serde(default)]
struct WasmVariables {
    locals: HashMap<String, String>,
    globals: HashMap<String, String>,
    defaults: HashMap<String, String>,
}

#[derive(Deserialize, Default)]
#[serde(default)]
struct WasmContext {
    user: WasmUserContext,
    char: WasmCharContext,
    chat: WasmChatContext,
    host: WasmHostContext,
    llms: WasmLLMsContext,
    mods: Vec<WasmModule>,
    vars: WasmVariables,
    jailbreak: String,
    main_prompt: String,
    global_note: String,
    trigger_id: Option<String>,
    rng_seed: u64,
    now_msec: f64,
    timezone: String,
    time_fmt: String,
    date_fmt: String,
}

#[derive(Serialize)]
struct WasmRenderResult {
    ok: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    output: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    changed_locals: Option<Vec<(String, String)>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    error: Option<String>,
}

fn to_js_vec(items: Vec<String>) -> Vec<JsString> {
    items.into_iter().map(JsString::from).collect()
}

fn to_js_map(items: HashMap<String, String>) -> HashMap<JsString, JsString> {
    items
        .into_iter()
        .map(|(k, v)| (JsString::from(k), JsString::from(v)))
        .collect()
}

impl From<WasmContext> for Context {
    fn from(w: WasmContext) -> Self {
        Context {
            user: UserContext {
                name: w.user.name.into(),
                persona: w.user.persona.into(),
            },
            char: CharContext {
                id: w.char.id.into(),
                name: w.char.name.into(),
                nickname: w.char.nickname.into(),
                scenario: w.char.scenario.into(),
                description: w.char.description.into(),
                personality: w.char.personality.into(),
                example_msg: w.char.example_msg.into(),
                greetings: to_js_vec(w.char.greetings),
                lorebooks: to_js_vec(w.char.lorebooks),
                emotions: to_js_vec(w.char.emotions),
                displays: to_js_vec(w.char.displays),
                assets: w.char.assets.map(to_js_vec),
                is_group: w.char.is_group,
            },
            chat: ChatContext {
                id: w.chat.id.into(),
                note: w.chat.note.into(),
                msgs: w
                    .chat
                    .msgs
                    .into_iter()
                    .map(|m| Message {
                        time: m.time,
                        role: m.role.into(),
                        data: m.data.into(),
                        json: m.json.into(),
                    })
                    .collect(),
                lorebooks: to_js_vec(w.chat.lorebooks),
                is_greeting: w.chat.is_greeting,
                greeting_index: w.chat.greeting_index,
                current_index: w.chat.current_index,
                current_role: w.chat.current_role.map(JsString::from),
                default_role: w.chat.default_role.map(JsString::from),
            },
            host: HostContext {
                version: w.host.version.into(),
                platform: w.host.platform.into(),
                host_language: w.host.host_language.into(),
                browser_language: w.host.browser_language.into(),
                screen_width: w.host.screen_width,
                screen_height: w.host.screen_height,
                max_context: w.host.max_context,
                jailbreak_on: w.host.jailbreak_on,
            },
            llms: LLMsContext {
                full_name: w.llms.full_name.into(),
                short_name: w.llms.short_name.into(),
                internal_id: w.llms.internal_id.into(),
                main_model: w.llms.main_model.into(),
                aux_model: w.llms.aux_model.into(),
                format: w.llms.format.into(),
                provider: w.llms.provider.into(),
                tokenizer: w.llms.tokenizer.into(),
                can_prefill: w.llms.can_prefill,
            },
            mods: w
                .mods
                .into_iter()
                .map(|m| Module {
                    lorebooks: to_js_vec(m.lorebooks),
                    namespace: m.namespace.map(JsString::from),
                    assets: m.assets.map(to_js_vec),
                })
                .collect(),
            vars: Variables {
                locals: to_js_map(w.vars.locals),
                globals: to_js_map(w.vars.globals),
                defaults: to_js_map(w.vars.defaults),
            },
            jailbreak: w.jailbreak.into(),
            main_prompt: w.main_prompt.into(),
            global_note: w.global_note.into(),
            trigger_id: w.trigger_id,
            rng_seed: w.rng_seed,
            now_msec: w.now_msec,
            timezone: w.timezone.into(),
            time_fmt: w.time_fmt.into(),
            date_fmt: w.date_fmt.into(),
        }
    }
}

#[wasm_bindgen]
pub fn render_cbs(template: &str, options_json: &str, context_json: &str) -> String {
    let w_opt: WasmOptions = match serde_json::from_str(options_json) {
        Ok(v) => v,
        Err(e) => {
            return serde_json::to_string(&WasmRenderResult {
                ok: false,
                output: None,
                changed_locals: None,
                error: Some(format!("options parse error: {e}")),
            })
            .unwrap_or_else(|_| "{\"ok\":false,\"error\":\"serialize error\"}".to_string());
        }
    };

    let w_ctx: WasmContext = match serde_json::from_str(context_json) {
        Ok(v) => v,
        Err(e) => {
            return serde_json::to_string(&WasmRenderResult {
                ok: false,
                output: None,
                changed_locals: None,
                error: Some(format!("context parse error: {e}")),
            })
            .unwrap_or_else(|_| "{\"ok\":false,\"error\":\"serialize error\"}".to_string());
        }
    };

    let compat = match w_opt.compat_mode.as_deref() {
        Some("panpka") => CompatFlags::PANPKA,
        _ => CompatFlags::COMPAT,
    };

    let default_budget = Budget::default();
    let opt = Options {
        budget: Budget {
            depth: w_opt.depth_budget.unwrap_or(default_budget.depth),
            alloc: w_opt.alloc_budget.unwrap_or(default_budget.alloc),
        },
        compat,
        visualize: w_opt.visualize,
        run_var: w_opt.run_var,
        rm_var: w_opt.rm_var,
    };

    let track_vars = opt.run_var;
    let before_locals = if track_vars {
        Some(w_ctx.vars.locals.clone())
    } else {
        None
    };

    let mut ctx: Context = w_ctx.into();
    let src = JsStr::from_utf8(template);

    match render(&src, &opt, &mut ctx) {
        Ok(out) => {
            let changed_locals = before_locals.map(|before| {
                let mut changed = Vec::new();
                for (k, v) in &ctx.vars.locals {
                    let ks = k.to_string_lossy().into_owned();
                    let vs = v.to_string_lossy().into_owned();
                    if before.get(&ks).map(String::as_str) != Some(vs.as_str()) {
                        changed.push((ks, vs));
                    }
                }
                changed
            });

            serde_json::to_string(&WasmRenderResult {
                ok: true,
                output: Some(out.to_string_lossy().into_owned()),
                changed_locals,
                error: None,
            })
            .unwrap_or_else(|_| "{\"ok\":false,\"error\":\"serialize error\"}".to_string())
        }
        Err(e) => serde_json::to_string(&WasmRenderResult {
            ok: false,
            output: None,
            changed_locals: None,
            error: Some(e.to_string()),
        })
        .unwrap_or_else(|_| "{\"ok\":false,\"error\":\"serialize error\"}".to_string()),
    }
}
