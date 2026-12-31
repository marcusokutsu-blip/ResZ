use resz_core::pack::{open_pack, pack_files, PackEffort};

#[test]
fn text_roundtrip_and_corrupt_open() {
    let data = b"residual seat holds the byte\n".repeat(20);
    let bundle = pack_files(&[("notes.txt".into(), data.clone())], PackEffort::Tight).unwrap();
    let opened = open_pack(&bundle.bytes).unwrap();
    assert_eq!(opened[0].data, data);

    assert!(open_pack(&[]).is_err());
    assert!(open_pack(&bundle.bytes[..bundle.bytes.len().min(6)]).is_err());
    let mut bad = bundle.bytes.clone();
    let last = bad.len() - 1;
    bad[last] ^= 0xff;
    let _ = open_pack(&bad);
}

#[test]
fn empty_and_tiny() {
    for data in [vec![], vec![7], vec![1, 2, 3]] {
        let bundle = pack_files(&[("x.bin".into(), data.clone())], PackEffort::Flash).unwrap();
        assert_eq!(open_pack(&bundle.bytes).unwrap()[0].data, data);
    }
}
