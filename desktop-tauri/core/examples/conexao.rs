//! Confere o HTTPS: cargo run --example conexao -- https://endereco
use rework_core::api::Api;
fn main() {
    let a = Api::new(&std::env::args().nth(1).expect("endereço"), None, None, "reWork-Desktop");
    println!("saúde: {:?}", a.json("GET", "/api/health", None).map(|v| v["build"].clone()));
    println!("sem login: {:?}", a.json("GET", "/api/files/sync/me", None).map_err(|e| e.status()));
    for (u, o) in [("https://expired.badssl.com", "vencido"), ("https://self-signed.badssl.com", "autoassinado")] {
        println!("certificado {o}: {:?}", Api::new(u, None, None, "teste").raw("GET", "/", &[], None, None).map(|r| r.status()).map_err(|e| e.code().to_string()));
    }
}
