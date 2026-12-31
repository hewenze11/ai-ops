from test_previews import BASE, PATH, RESULT, claim, env, preview_body, propose, report


def test_verified_patch_api_preview_approve_execution_and_receipt():
    c, admin, agent = env()
    verification = {'endpoint': 'ready', 'policy_sha256': 'e' * 64, 'rollback': 'restore_base'}
    _, task_id = propose(c, admin, steps=[{'action': 'file.patch', 'params': {
        'path': PATH, 'base_sha256': BASE, 'verification': verification,
        'edits': [{'old_text': 'client_max_body_size 8m;', 'new_text': 'client_max_body_size 9m;'}]}}])
    preview = claim(c, agent)
    assert preview['preview'] is True and preview['steps'][0]['program'] == '__verified_patch_v1__'
    url = f'/api/v1/tasks/{task_id}/approve'
    evidence = {'payload_sha256': preview['approval']['payload_sha256'], 'result_sha256': RESULT}
    assert c.post(url, headers=admin, json=evidence).status_code == 409
    assert report(c, agent, preview, preview_body(preview)).json()['previewed']
    for wrong in ({}, {**evidence, 'payload_sha256': 'd' * 64}, {**evidence, 'result_sha256': 'd' * 64}):
        assert c.post(url, headers=admin, json=wrong).status_code == 409
    assert claim(c, agent) is None
    assert c.post(url, headers=admin, json=evidence).status_code == 200
    execution = claim(c, agent)
    assert execution['id'] == task_id and 'preview' not in execution
    assert execution['claim_id'] != preview['claim_id'] and execution['approval'] == evidence
    assert execution['steps'][0]['params']['verification'] == verification
    assert report(c, agent, preview, preview_body(preview)).status_code == 403
    receipt = {'claim_id': execution['claim_id'], 'status': 'succeeded', 'exit_code': 0,
               'change_report': [{'step': 1, 'status': 'succeeded', 'phase': 'VERIFIED'}]}
    assert report(c, agent, execution, receipt).status_code == 200
    assert report(c, agent, execution, receipt).json()['duplicate']
    assert c.get(f'/api/v1/tasks/{task_id}', headers=admin).json()['result']['change_report'][0]['phase'] == 'VERIFIED'
    assert claim(c, agent) is None
