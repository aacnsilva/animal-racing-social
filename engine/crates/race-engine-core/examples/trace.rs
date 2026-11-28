#[path = "../tests/support/mod.rs"]
mod support;

use race_engine_core::{EntrantState, plan_race, simulate};

#[expect(clippy::print_stdout, reason = "trace output is written to stdout")]
fn main() {
    let args: Vec<String> = std::env::args().collect();
    let venue = support::venue(args.get(1).map_or("v_jungle_marathon", String::as_str));
    let species = args.get(2).map_or("HORSE", String::as_str);
    let params = support::params();
    let field = support::uniform_field(species, |index| support::TEMPERAMENTS[index % 4]);
    let temperament = |id: &str| {
        field[id[1..].parse::<usize>().unwrap() - 1]
            .temperament
            .key()
    };
    let plan = plan_race(&params, &venue, species, &venue.class, &field).expect("plan");
    let inputs = support::race_inputs(species, plan.laps, field.clone());
    let seed_value: u8 = args
        .get(3)
        .and_then(|value| value.parse().ok())
        .unwrap_or(1);
    let sealed = simulate(&params, &venue, &inputs, &[seed_value; 32]).expect("simulate");
    let script = &sealed.script;
    let length = script.track.length.0;
    let finish_tick = script.result.finish_tick;
    println!(
        "laps {} length {length} finishTick {finish_tick}",
        plan.laps
    );
    for fraction in [0.1, 0.25, 0.5, 0.75, 0.85, 0.9, 0.95] {
        let tick = script
            .ticks
            .iter()
            .find(|tick| {
                tick.entrants.iter().map(|e| e.dist.0).fold(0.0, f64::max) >= fraction * length
            })
            .expect("tick");
        let cells: Vec<String> = tick
            .entrants
            .iter()
            .map(|e| {
                let (dist, speed, stamina) = (e.dist.0, e.speed.0, e.stamina_pct.0);
                let short = &temperament(&e.id)[..2];
                format!("{}:{short}{dist:.0}/{speed:.1}/{stamina:.0}", e.pos)
            })
            .collect();
        let percent = fraction * 100.0;
        println!("{percent:>4.0}% t{:>4} {}", tick.tick, cells.join(" "));
    }
    for entrant in &script.result.entrants {
        let tired = script
            .ticks
            .iter()
            .filter(|tick| {
                tick.entrants
                    .iter()
                    .any(|e| e.id == entrant.id && e.state == EntrantState::Tired)
            })
            .count();
        println!(
            "{} {} {:?} pos {} time {:?} tiredTicks {tired}",
            entrant.id,
            temperament(&entrant.id),
            entrant.result_status,
            entrant.official_position,
            entrant.finish_time_ms,
        );
    }
}
